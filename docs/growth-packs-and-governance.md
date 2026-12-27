# Growth packs, Action Ledger governance and the links attribution loop

One Apache-2.0 install of Connections can replace three tools:

- The event pipeline (Segment, RudderStack). Growth packs ship a tracking plan, destinations, audiences and journeys in one portable config document.
- Server-side conversion tracking (Elevar). The pipeline sends verified purchases and refunds with explicit money.
- Owned links (Branch, Bitly). Short links, QR codes and deferred deep links report the verified net revenue of each link.

Connections can submit selected changes to the Action Ledger for review.

## Action Ledger v2 governance

Code: `packages/server/src/governance/action-ledger-bridge.ts`, `packages/server/src/governance/routes.ts`.

### Governed actions

| Action type | Typical risk |
| --- | --- |
| `connections.config.apply` | high |
| `connections.tracking_plan.put` | medium, high when any [source or default](tracking-plan-versions.md) uses drop |
| `connections.profile.split` | high |
| `connections.segment.handoff` | medium |
| `connections.audience_sync.activate` | high |
| `connections.journey.go_live` | high |

A `GovernedMutationRequest` carries `{ workspaceId, actorKind, actorId, actionType, idempotencyKey, riskTier, summary, impactPreview }` and optional server-generated `configReview`. It is parsed at the boundary. The parse refuses the request when:

- the summary or the impact preview holds an email, a phone number, a key named for personal data (`email`, `phone`, `address`, `ip` and so on) or a raw secret;
- `actorId` is not an opaque id. An email address is not accepted.

Errors name the path and a code, never the value.

### Modes

Set the mode with `CONNECTIONS_ACTION_LEDGER_MODE`.

| Mode | Ledger down | No warrant | Rejected proposal |
| --- | --- | --- | --- |
| `off` (default) | nothing is sent | runs | runs |
| `advisory` | runs, warning `ledger_unavailable` | runs, warning `warrant_required` | runs, warning `proposal_rejected` |
| `enforced` | refused, 503 `ledger_unavailable` | high risk, or not approved outright: refused, 428 `warrant_required` | refused, 403 `proposal_rejected` |

In enforced mode, a warrant is redeemed once. A second use is refused with 409 `warrant_already_redeemed`. A warrant for another action is refused with 403 `warrant_invalid`.

After the mutation runs, the bridge settles its outcome:

- `succeeded`: the mutation returned.
- `failed`: the mutation threw.
- `outcome_unknown`: the mutation threw `OutcomeUnknownError`, because its answer was lost after it may have committed.

The ledger answers with a receipt signed with Ed25519. `verifyActionReceipt(receipt, publicKey)` checks it offline. The bridge keeps only a receipt that names this action, workspace, idempotency key, outcome and warrant. It stores the receipt and records whether its signature verified.

### Configuration

| Variable | Meaning |
| --- | --- |
| `CONNECTIONS_ACTION_LEDGER_MODE` | `off`, `advisory` or `enforced`. Any other value stops the process at startup. |
| `CONNECTIONS_ACTION_LEDGER_CONFIG_REVIEW` | `off` by default. `independent` requires enforced mode and the extension below. |
| `CONNECTIONS_ACTION_LEDGER_URL` | The ledger's origin. Must be https on a public host. Required unless the mode is off. |
| `CONNECTIONS_ACTION_LEDGER_TOKEN` | The bearer token of this install. |
| `CONNECTIONS_ACTION_LEDGER_RECEIPT_PUBLIC_KEY` | The ledger's Ed25519 key, as PEM or base64 DER. Required in enforced mode. |

A plain-http loopback origin is accepted only when code passes `loopbackOrigin`. Tests do this. The environment and requests cannot set it.

### Independent review for configuration promotion

Enable `independent` only with Console OIDC and a ledger that supports this extension. The ordinary v2 redemption reply lacks reviewer evidence and cannot authorize a promotion under this policy. The local conformance test uses signed Console tokens, PostgreSQL and a simulated ledger. Verify your ledger separately before enabling the setting.

1. Export the source workspace with `GET /v1/config/export`. Prepare the target overlay with the target environment's credential references. Keep destinations disabled for a draft promotion. Review activation separately.
2. As the target operator, call `POST /v1/config/diff` against the target. Send the same config, overlay and prune setting to `POST /v1/config/apply` with `dry_run: false`, the target's `current_revision` as `expected_revision`, the reviewed `plan_hash` and a fresh `idempotency_key`. The server checks the plan before contacting the ledger. Without a warrant it returns 428 and a Decision Card link.
3. A different authorized person reviews the target diff. The ledger must authenticate that person and bind its approval to the proposal's `config_review`. This object contains `expected_revision`, `plan_hash` and `request_sha256`. The last field covers workspace, requesting Console actor, config, overlay, prune, revision, plan and caller key. The ledger key is `cfg_` followed by the digest. The database keeps the caller's original key. The ledger receives no config values or credential references.
4. Resubmit the same request with the single-use warrant in `x-archway-warrant`. Alongside the usual redemption fields, the trusted ledger must return `config_review: { request_sha256, approver: { kind: "person", id: "console:<sub>" } }`. Return the approved digest from the original proposal. Use stable, case-sensitive subject IDs from the same Console issuer as the operator. Connections rejects missing or matching identities, an incorrect digest and stale reviews. If the ledger consumed a warrant for this action but the reviewer or digest check fails, Connections reports a failed outcome for that warrant and leaves the target unchanged. Review the fresh diff and obtain a new warrant before retrying.
5. The writer checks the target revision and plan again inside the transaction. Verify the receipt, read back the target bindings and check for an empty second diff.

If the apply response is lost, the original Console operator can repeat the identical request with the same key and no warrant. A committed change returns its stored config receipt with `idempotent_replay: true` without proposing or applying again. This recovery requires the original workspace, review policy, operator and request. The receipt describes the commit. Read back the workspace separately to see any later changes.

This also covers the v1 form of `POST /admin/v1/workspaces/:ws/config/apply`. The policy refuses legacy config writes without a reviewed plan and writes authenticated by a shared admin key. Previews remain available. Direct destination edits, test warehouse operations and other admin routes retain their existing controls. This setting alone cannot enforce independent review across every mutation path.

### The wire protocol

Every call sends:

- `x-archway-version: 2026-12-12`
- the bearer token
- an `idempotency-key` header

Every call follows no redirect, ends after 10 seconds, and reads at most 64 KiB of the answer.

| Call | Body | Answer |
| --- | --- | --- |
| `POST /v1/actions/propose` | `workspace_id`, `actor`, `action_type`, `idempotency_key`, `risk_tier`, `impact: { headline, risk_tier, action_type, items: [{ label, value }] }` | `{ action_id, status: approved \| pending_approval \| rejected, decision_card_url }` |
| `POST /v1/warrants/redeem` | `workspace_id`, `action_id`, `action_type`, `idempotency_key`, `warrant_token` | `{ warrant_id, action_id }`. 409 when the warrant was used. |
| `POST /v1/actions/:id/settle` | `workspace_id`, `action_type`, `idempotency_key`, `warrant_id`, `outcome`, `settled_at` | `{ receipt }`, signed |
| `GET /v1/attention?workspace_id=…` | none | `{ pending_count, action_types }` |

The `impact` object is ready for `<ImpactPreview />`. A Decision Card link is used only when it is on the ledger's own origin. Any other link is replaced by `<ledger>/actions/<id>`.

Logs keep error codes only. Every logged message passes through `makeScrubber`, which removes the token and the warrant.

### Admin routes

| Route | What it does |
| --- | --- |
| `GET /workspaces/:ws/governance/attention` | Returns `{ mode, ledger: off \| ok \| unavailable, pending_count, action_types }` for the Console attention inbox. A ledger that is down still answers 200. |
| `POST /workspaces/:ws/governance/propose` | Proposes without running anything. Answers 201 with `action_id`, `status`, `requires_warrant` and `decision_card_url`. |

A governed admin route calls `bridge.govern(request, c.req.header(WARRANT_HEADER), execute)` and maps a refusal to its `httpStatus`. The warrant header is `x-archway-warrant`.

## Growth packs

See `agent-pack/growth-packs/README.md`. Each pack:

- passes `validateConnectionsConfigV1` and the server's validation with the real adapters;
- holds `$secretRef` slots only, and no personal data;
- carries its canonical `content_sha256`.

## The links → pixel → order attribution loop

Code: `packages/server/src/links/attribution-loop.ts`, `packages/server/src/links/attribution-loop-routes.ts`.

`GET /workspaces/:ws/links/attribution?days=30&currency=USD` returns a `LinkAttributionReport`.

A second report, [creator credit from discount codes](creator-credit.md), credits an order by the code that the shopper typed. It does not look at links, and this report does not look at codes. One order can be in both, so never add the two.

### The loop

1. A shopper clicks a short link or scans its QR code. A native app may instead resolve a deferred deep link. The click is recorded as a `link_clicked` event, and the resolve is recorded on the deferred intent.
   - Not counted: `HEAD` requests, speculative loads (prefetch, prerender, preview), and the crawlers, link previews and command-line clients that the server knows by their user agent. They get the same redirect.
   - A browser reuses a counted plain web redirect for one minute. A repeat click in that minute does not reach the server, so it is not counted. An edited, disabled or expired link reaches that browser at most a minute late. Click counts are not unique visitors.
   - A click states no consent, so it has consent `unknown`. It is not sent to destinations that need analytics or marketing consent, such as ClickHouse. The analytics overview reads click numbers from PostgreSQL, also when ClickHouse is configured. Its other numbers then come from ClickHouse and leave clicks out.
   - Ad click IDs on the short link pass through to the web destination: the parameters in `CLICK_ID_QUERY_PARAMS`, such as `gclid` and `fbclid`, and also Google's `_gl` and Klaviyo's `_kx`. No other parameter does. The click event and the deferred intent do not store them. They are not added to app store or Android fallback redirects. They are also left out when the URL would be longer than 2048 characters.
2. The redirect adds the link's UTM values to the target URL. It leaves out a value that the target already sets, and it keeps the rest of the target's query as written.
3. The Pixel records the visit as `context.touch`, and the cart carries the touches in `__archway_touches`.
4. The signed paid order writes its fact to `order_attribution`.
5. The report reads the fact through `order_attribution_readable`. It credits the order to the link whose UTM values the latest explained touch carries. It adds the verified (trust ≥ 2) purchase amount and subtracts verified refunds.

### Fields of each link

- `code`, `campaign_id`, `utm_source`, `utm_medium`, `utm_campaign`
- `clicks`, `deferred_resolves`
- `attributed_orders`
- `attributed_gross_revenue_minor`, `attributed_refunds_minor`, `attributed_net_revenue_minor`
- `other_currency_orders`
- `conversion_rate`, which is attributed orders divided by clicks

### Privacy

Order facts come only from `order_attribution_readable`, never from `order_attribution`. That view decides at read time. A consent refusal, a withdrawal, or an erasure tombstone of any key an order reaches removes that order from the next report. No job has to run first. The end-to-end test proves this: right after a withdrawal the report no longer counts the order, and its row holds no value.

The report holds no order id, visitor id, click id or person key.

### Matching rules

These rules are deterministic.

- A link explains a touch when all of these hold:
  - the link sets at least one UTM value;
  - every UTM value the link sets equals the touch's value;
  - the touch is not older than the link.
- Among the touches that some link explains, the latest one wins.
- When several links explain that touch, the link that sets the most UTM values wins. A tie goes to the oldest link, then to the lowest code.
- Give each link its own code as `utm_content`, so no other link or campaign can share its credit.

### Money

- Each order counts one verified purchase: the copy with the highest trust, then the first received.
- Each refund counts once. A refund is known by its `refund_id`, else by the id inside its event id `refund_<order>_<refund>`, else by its event id. So a refund that two sources sent, such as the engine source and the webhook source, counts once. The refunded amount is the larger of two figures: the sum of the individual refund amounts, or the largest cumulative snapshot. It is never more than the purchase.
- A report has one currency. It is the currency you ask for. If you ask for none, it is the currency with the most attributed orders. Orders in any other currency count in `other_currency_orders` and add no money.

### Mounting

Mount `mountLinkAttributionRoutes` before `mountAdminLinkRoutes`. That module's `/workspaces/:ws/links/:id` route answers 404 for any id that is not a UUID, so it would shadow `/links/attribution`. A test checks this.

## Owner actions left for Wave 3B integration

- Mount `mountGovernanceRoutes` and `mountLinkAttributionRoutes` (the latter before `mountAdminLinkRoutes`) in `packages/server/src/app.ts`.
- Wrap the governed admin routes in `bridge.govern`.
- Add durable receipt storage. This needs a migration. The bridge takes any `ReceiptStore`, and the default keeps receipts in memory.
- Add the growth pack files and their checksums to `agent-pack/archway.manifest.json`.
