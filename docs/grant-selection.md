# Select and authorize a Data Manager destination

The host can opt into a dispatch check for Google Ads Data Manager. Install the credential source and adapter together when constructing the server worker dependencies.

```ts
import { withDataManagerSelection } from "./packages/server/src/connector-selection.ts";

const checked = withDataManagerSelection(deps, acquireLease);
await runWorkerOnce({ ...deps, ...checked });
```

The host supplies `acquireLease(request)` for the exact workspace, destination and credential reference. A missing lease pauses the destination. Return the client ID, client secret and refresh token only to the worker in the lease. Bind its `readGrant(signal)` method to that credential generation. Consult current authority every time and return null after revocation or replacement. A lookup exception produces a generic retryable error.

The worker checks the active native grant, Data Manager scope, customer and optional manager IDs and the exact enabled `UPLOAD_CLICKS` resource before acquiring a token and immediately before every conversion POST. After a cached token receives a 401, it checks again before forced renewal and before resending. A mismatch parks the affected deliveries for reauthorization. Revocation cannot recall a request already dispatched. Hosts should rotate credentials by replacing the lease and invalidating old readers.

Use `describeConnectorSelection(type, config)` to display the configured target. It returns native customer and action IDs, a Segment bridge with its integration names and region, or null for an unsupported or invalid selection. Configuration alone never grants permission.

## Local verification

Use Node 24 and point `TEST_DATABASE_ADMIN_URL` at a disposable PostgreSQL 18 cluster on 127.0.0.1, database `postgres`.

```sh
node --test --test-concurrency=1 scripts/grant-proof.mjs packages/server/test/connector-selection.test.ts packages/destinations/src/google*/*.test.ts
```

The proof exercises the real app, worker, OAuth cache and Data Manager adapter with in-process endpoints. It checks access-token refresh, refresh-token replacement, wrong account and action, revocation before and after expiry, and the next retry. It interrupts initial OAuth, a cached-token 401 and forced renewal with both revocation and a lookup outage. Each case checks the exact requests sent and the worker outcome. It scans API replies, configuration, the queue and logs for synthetic credentials including a token echoed by the simulated provider.

This opt-in integration leaves the default worker and Segment routing unchanged. It does not connect to Archway Connect, obtain live Google consent, or verify vendor processing.
