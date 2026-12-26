# Journey delivery across Connections and Campaigns

Run the contract test from Connections with a trusted local Campaigns checkout, both workspaces' dependencies installed, Node 24.22 or 26 and a disposable PostgreSQL 18 cluster listening on loopback. Use the cluster's own port. The test fixture creates a fresh database and a separate schema for Campaigns, then discards the fixture.

```sh
CAMPAIGNS_ROOT=../archway-campaigns \
TEST_DATABASE_ADMIN_URL=postgresql://postgres@127.0.0.1:55432/postgres \
node --test scripts/channel-proof.mjs
```

The tested Campaigns source tree is `adc7a57dedf5a12855944299bda3efa0f4e8eee3`, also available at Campaigns commit `001921cd12c093d7d74c90ae4a67c206e0be6b41`. The test loads Campaigns from source. It does not fetch a checkout, modify Campaigns, use account credentials or contact any provider.

## What the test checks

Connections enrolls a synthetic customer in a stored journey. Campaigns publishes the matching version under a simulated operator and refuses the same publication as Eve. Both applications use their real HTTP handlers through in-process requests. Campaigns checks current reachability through its Connections directory. Captures replace external providers.

The worker waits 60 seconds on a controlled clock. A simulated directory outage defers the first email. The worker retries with the original key after recovery. Each external channel's stored journey step must match a capture ID. The request must carry the expected workspace, profile, journey version and template version.

| Channel | Delivery proof | Stop or recovery proof |
| --- | --- | --- |
| Email | Validated and published template renders the customer's name. Two releases of the same review item produce one capture. | Retraction cancels a held item. A hard bounce blocks release. A one-click unsubscribe yields a stable event ID on retry and blocks scheduled and new sends. |
| SMS | A seeded published template renders the journey code for the consented phone. | A STOP event prevents another capture. Foreign templates and push templates fail. |
| Push | A seeded published template renders the code for the registered device token. | Revoking the token in Connections prevents another capture. |
| In-app feed | The local inbox stores one delivered row for the profile and run. | The test covers storage only. |
| WhatsApp | Connections refuses the journey definition. | The journey channel remains unavailable. |

Two published journeys target a second subscriber on a static list. While the first worker holds the only email slot and waits for a directory lookup, the second worker defers at the cap. The subscriber unsubscribes twice before the lookup returns a 503. The first worker releases its reservation and retries with the same key at 60 seconds. The second retries after the cap window closes. Both journey histories must show suppression. The list still contains the subscriber, no email quota remains consumed and no additional email reaches the capture.

The second test starts a one-hour delay at 01:45 in New York on the spring daylight saving transition. An orders/paid event exits one buyer and a different profile withdraws consent. A new publication keeps earlier enrollments on the previous template. At 03:45 a separate Node process claims two runs and exits before dispatch. The replacement must wait for lease expiry. The captured recipients and template IDs must show exactly one original send and one edited send. The test covers a crash before sending. A crash after provider acceptance requires separate receipt reconciliation.

The test supplies synthetic publication authority and a simulated clock. It seeds the same graph in both applications. External transport, automated publication between services, sender approvals, localization, device display, inbox placement, carrier receipts and provider feedback authentication require separate evidence. The bounce, STOP and token events enter through Connections' batch API. One-click unsubscribe runs in Campaigns. The test makes no assertion about downstream synchronization of that unsubscribe.

The scheduled email now has one trace from the person-approved flow version to the captured provider reply. The test creates a temporary signing key, delivers a Resend-format permanent bounce twice with the captured message ID, and checks for a single feedback event. It passes that event through Connections using the fixture recipient, posts the same message's one-click unsubscribe twice and checks that the next send stays suppressed. The test covers the local feedback handlers. It does not establish provider delivery or automatic identity resolution in a hosted session.
