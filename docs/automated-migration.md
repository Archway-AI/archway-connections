# Automated migration from Segment, RudderStack or Elevar

Move a workspace from Segment, RudderStack or Elevar to Archway in about half a day, with no gap in delivery. Importers turn the incumbent's export into an `archway.connections.config.v1` file. Shadow parity compares both systems on the same traffic. Each destination switches only after a human approves its Decision Card.

All four tools run offline. They read the export you give them and never call the incumbent or the Admin API.

## Workflow

1. **Import.** Run the importer for your incumbent. It returns a validated config, a `required_secrets` list, a gap report and `cutover_targets`.
2. **Provision secrets.** Set every env var in `required_secrets` in the worker environment. The config holds `$secretRef` placeholders only.
3. **Apply.** Run `connections_config_diff`, then `connections_config_apply` after approval. Every destination starts disabled and in test mode. The tracking plan starts as a draft in `observe` mode, so nothing is dropped.
4. **Collect in shadow.** Point the app at Archway collectors (see [Collecting Segment SDK events](migrate-from-segment.md)). Keep the incumbent delivering. For Segment, the temporary relay forwards the targets Segment still serves.
5. **Compare.** Export a sample of what the incumbent delivered and what Archway would deliver for the same window. Run `connections_shadow_parity_report` with the `cutover_targets` from step 1.
6. **Cut over.** When the verdict is `ready_for_cutover`, approve the Decision Cards one destination at a time. Each card names the exact `segment-handoff` call or `connections_config_apply` change, with a rollback step.

## Tools

| Tool | Reads | Returns |
| --- | --- | --- |
| `connections_import_segment_plan` | Segment Public API tracking plan with rules, and the `{ sources, destinations }` catalog | Config, relay per source, money rules, gap report with relay recommendations |
| `connections_import_rudderstack_config` | RudderStack workspace config, and `rudder-cli` `events`, `properties` and `tp` specs in YAML or JSON | Config, transformation checklist |
| `connections_import_elevar_config` | Elevar server-side container | Paired-shop config with Meta, GA4, Google Ads and Klaviyo money rules |
| `connections_shadow_parity_report` | Two `{ events }` samples and `cutover_targets` | Verdict, blockers, cutover plan, Decision Cards when ready |

The SDK exports the same functions: `importSegmentPlan`, `importRudderstackConfig`, `importElevarConfig` and `computeShadowParityReport`.

## What the importers guarantee

- **No raw secrets.** Write keys, tokens and API secrets are dropped. `stripped_secrets` lists where each one was, by path. A webhook URL that carries a credential is refused, not copied. The final config passes `validateConnectionsConfigV1`, which rejects raw secrets again.
- **Exact env var names.** Each destination gets `credentialRef: { "$secretRef": "env:<ref>" }`. `required_secrets[].env_var` names the variable the worker reads: `CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_<TYPE>_<KEY>`. Pass `workspace_id` to fill in the workspace part. Without it the name keeps a `<WORKSPACE_ID>` slot.
- **Deterministic output.** The same export gives the same config and `content_sha256`, whatever the order of sources, destinations or rules.
- **Safe defaults.** Sources default to `unknown` consent. Destinations start disabled and in test mode. Tracking plans start as drafts in `observe` mode.

### Segment

Browser and mobile sources become `pixel` sources. Server libraries become `http` sources. Cloud sources Archway cannot collect appear as gaps.

Each destination takes one of four routes, recorded in `cutover_targets[].mode`:

| Mode | When | Cutover |
| --- | --- | --- |
| `segment_handoff` | Archway has a direct adapter and the relay supports the target | Relay first, then `segment-handoff` to the direct destination |
| `direct_enable` | Direct adapter, relay cannot carry it | Enable the direct destination, then turn Segment's off |
| `relay_only` | Relay can carry it, no direct adapter | Stays on the relay |
| `keep_incumbent` | Neither | Stays on Segment |

The importer creates one `segment` relay per source with the supported targets. Create a dedicated Segment source in the same region for it. Money rules come from the destination's mapping: `properties.total` maps to `order_total`, `properties.revenue` to `revenue`. Without a mapping the rule is `revenue` and `basis` says `default`.

The tracking plan keeps `TRACK`, `PAGE` and `SCREEN` rules under canonical names, such as `Order Completed` to `purchase_observed`. With a server source the plan also covers `purchase`. `IDENTIFY` and `GROUP` rules describe traits, so they appear as warnings.

### RudderStack

The importer reads the workspace config as JSON text or an object, and `rudder-cli` specs as YAML or JSON. It resolves `#/events/<group>/<id>` and `#/properties/<group>/<id>` references. The YAML reader accepts the subset `rudder-cli` writes. It refuses anchors, aliases, tags, block scalars, tabs and duplicate keys instead of guessing.

Archway does not run user code. Each transformation gets a checklist entry. It names what the code does and the Archway feature that replaces it:

| Pattern | Archway equivalent |
| --- | --- |
| `drops_events` | Destination `eventFilter.exclude` or `eventFilter.when` |
| `renames_events` | Destination `config.eventMap` |
| `hashes_identifiers` | Adapters hash per vendor rules |
| `edits_properties`, `edits_traits` | Tracking plan rules, or fix the call in the app |
| `network_call`, `batch_transformation` | None. Marked not portable and reported as a gap |
| `embedded_secret` | Rotate it; adapters read `$secretRef` only |

Code is scanned but never copied into the output.

### Elevar

The importer builds a paired shop. A `pixel` source carries browser events at trust 1. An `engine` source receives Shopify order webhooks at trust 2. The engine's paid order is the sale. A browser purchase never fires one, so revenue stays accurate.

Meta, GA4, Google Ads and Klaviyo become direct destinations with money rules. A `subtotal` or `revenue` setting maps to `revenue`; a `total` setting maps to `order_total`. Elevar event toggles become `eventFilter.include` under canonical names. TikTok has no Archway adapter yet. It is reported as a `keep_incumbent` gap that keeps its money rule.

## Shadow parity report

Both samples have the form `{ "events": [ ... ] }`. Each event has `event_name` and may have `event_id`, `order_id`, `currency`, `revenue_minor`, `tax_minor`, `shipping_minor`, `refund_minor`, `identifiers`, `consent_scope` and, on the Archway side, `delivery_status`. Events join on `event_id`, then on the purchase `order_id`. Archway keeps Segment's `messageId` as its `event_id`.

The report contains counts, names and codes only. Raw emails, phones, click IDs, hashes, event IDs and order IDs stay out of it. `report_sha256` is the digest of the report, and each Decision Card carries it.

| Check | Blocks cutover | Needs review |
| --- | --- | --- |
| Event types | An incumbent event type Archway never produced | Counts differ by more than 1% after intentional privacy blocks |
| Revenue | Purchase or refund totals differ by more than 0.1% for an unexplained reason | Totals differ only by tax or shipping, so the amount basis differs |
| Identifiers | A hash differs for no known reason | Gmail dot and +tag removal, case or whitespace, or the E.164 `+`. Archway drops a match input on more than 1% of events |
| Consent | Archway blocked a granted event, lost an incumbent's grant, or delivered an event the incumbent recorded as denied | — |

An event Archway blocks for missing consent counts as an intentional privacy block, not as a missing event. Google Ads expects Gmail dots and +tags removed before hashing; Meta expects trim and lower-case only. A difference there is expected per destination, so it asks for review rather than blocking.

The verdict is `blocked` with any blocker, `review_required` with any review item, and `ready_for_cutover` otherwise. `cutover_plan.status` is `ready` only for `ready_for_cutover`. When held, `held_by` lists the finding codes.

For `segment_handoff` the plan lists the documented sequence: preview, drain, switch with the preview's `revision`, verify, and rollback with `"to": "segment"`. For `direct_enable` it lists the config apply, verify, turning the incumbent off, and rollback. The MCP tool returns a Decision Card for each switch or enable step only when the verdict is `ready_for_cutover`.

## Limits

- The importers read exports you supply. They do not fetch from Segment, RudderStack or Elevar.
- Direct adapters cover Meta, GA4, Google Ads, Klaviyo, HubSpot, PostHog and webhooks. Other vendors appear as gaps.
- Google Ads needs a conversion action per event. Add any the export did not carry.
- Destination names and Segment target names are not secrets and appear in the output.

## Agent Pack skill

The text below is the `connections-migrate` skill. It is staged here because adding `agent-pack/skills/connections-migrate/SKILL.md` requires a matching `agent-pack/archway.manifest.json` entry and four `permissions.json` allow entries; without them `verifyConnectionsAgentPack` fails. The integration step that registers the four tools should create the file from this text and update both.

```markdown
---
name: connections-migrate
description: Migrate a workspace from Segment, RudderStack or Elevar to Archway Connections with offline import, shadow parity and Decision-Card-gated cutover.
allowed-tools:
  - connections_import_segment_plan
  - connections_import_rudderstack_config
  - connections_import_elevar_config
  - connections_shadow_parity_report
  - connections_config_validate
  - connections_config_diff
---

# Connections Migration

Use this workflow to move a workspace off Segment, RudderStack or Elevar without a gap in delivery.

1. Run the importer for the incumbent with `workspace_id` set. Stop if `status` is `invalid` and report the issues.
2. Report `gaps` grouped by `recommendation`, and every `required_secrets[].env_var`. Never ask for or repeat a secret value.
3. Run `connections_config_validate`, then `connections_config_diff` on the imported config. Ask a human to approve the `decision_card` before anyone runs `connections_config_apply`.
4. After shadow collection, run `connections_shadow_parity_report` with both samples and the importer's `cutover_targets`.
5. If the verdict is `blocked` or `review_required`, report each finding code and detail and stop. Do not propose cutover.
6. If the verdict is `ready_for_cutover`, present the returned Decision Cards one destination at a time, in plan order. Each needs its own human approval.
```
