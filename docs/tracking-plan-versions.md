# Roll out a tracking plan by source

Use the Studio tracking plan editor or PUT a complete plan to
`/admin/v1/workspaces/{workspace}/tracking-plans`. Save the following as
`offers.json` to try it in a test workspace. This plan drops unlisted
events by default. Start with `draft` while editing, then publish with
`active` after reviewing all affected sources.

```json
{
  "name": "offers",
  "status": "draft",
  "enforcement_mode": "drop",
  "rules": {
    "events": {},
    "allow_unlisted_events": false,
    "versions": {
      "v1": {
        "allow_unlisted_events": false,
        "events": {
          "custom_offer": {
            "properties": { "price": { "type": "number", "required": true } }
          }
        }
      },
      "v2": {
        "allow_unlisted_events": false,
        "events": {
          "custom_offer": {
            "properties": {
              "price": { "type": "number", "required": true },
              "channel": { "enum": ["web", "store"], "required": true },
              "currency": { "type": "string", "required_if": { "property": "channel", "equals": "web" } }
            }
          }
        }
      }
    },
    "sources": [
      { "name": "web", "version": "v1", "enforcement_mode": "observe" },
      { "name": "checkout", "version": "v2", "enforcement_mode": "quarantine" }
    ]
  }
}
```

The authenticated source selects its complete contract by exact workspace
source name. Reusing a name inherits its binding. Each version has its own
events and defaults to allowing unlisted events. Unbound sources use the
top-level rules and mode. Here, web warns on a missing price. Checkout
quarantines a web offer without currency. A store offer can omit currency.
A condition must match a declared enum value on a different property.

## Check producers

Run from the repository root with Node 24 and workspace dependencies installed.
Pass a PUT document or one plan from the admin response through stdin.
Omit the source argument for the default rules.

```sh
node scripts/tracking-types.ts checkout < offers.json > checkout.ts
```

```ts
import type { Track } from "./checkout.ts";
const track: Track = client.track.bind(client);
track("custom_offer", { price: 6, channel: "web", currency: "USD" });
```

The generated type covers declared event names and property conditions.
The server still enforces integer bounds, rate limits, consent and delivery policy.

## Correct, roll back or retire

Quarantine records redacted rule violations. Correct the original event at
the source and resubmit with the same event ID. The active contract checks
it again. A retry after acceptance uses normal deduplication.

While a plan remains a draft, edit its versions in place. After publishing,
keep all previous definitions in subsequent PUTs and append a new version
for a change. To roll back checkout, switch its binding to v1 and retain
v2. To retire the plan, set status to `disabled` and sources to `[]`.
Restore the saved bindings and activate the plan to resume. Only one plan
is active per workspace. Deactivation without a replacement leaves the
workspace without tracking plan enforcement.

The numeric revision tracks changes to the entire plan. Each named version
remains immutable within its plan row. Keep that row when rolling back.
A versioned plan can hold up to 20 versions and 100 bindings within 64 KiB
including expanded defaults.

## Investigate a quarantine

In Studio, expand the tracking plan under Schemas and Governance to see each
source, version, enforcement mode and the full rules. Edit a versioned plan in
Raw rules JSON. Give bindings the exact source name without surrounding spaces.
Keep the existing labels when introducing a new version.

Contract violations shows the count of distinct open events across the workspace
and up to 100 recent rule failures. A single event can violate multiple rules.
Expand the identifier to compare its fingerprint. Custom names and IDs are
redacted. Older failures without a plan revision stay in history only.

Correct the input at the original source. Resubmit the same ID and event name
under the same plan revision, or rerun a warehouse sync after fixing its row.
The server closes the matching review only after accepting the correction.
A delayed invalid copy remains blocked. Changing the plan leaves earlier
reviews in history and does not certify those inputs. The review log follows
the workspace's violation retention policy. Delivery still requires consent.

When an alert notifier is configured, workers group open violations by
workspace, source and plan revision. A rejected notification can retry on
the next evaluation. If a worker exits, another can reclaim the batch after
20 minutes. A receiver that accepted a request before the worker lost its
acknowledgment may see a duplicate. No quarantined payload is sent or stored
for replay by this feature.
