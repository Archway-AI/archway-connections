# @archwayai/connections-sdk

Destination adapter contract, credential sources, secret-scrubbing HTTP helper, hashing/phone utilities, and recorded-fixture contract-test harness for [Archway Connections](https://github.com/Archway-AI/archway-connections).

## Install

```bash
pnpm add @archwayai/connections-sdk @archwayai/connections-spec
```

## Usage

```ts
import { EnvCredentialSource, classifyByStatus, request, sha256Hex, toE164 } from "@archwayai/connections-sdk";
import type { DestinationAdapter } from "@archwayai/connections-sdk";

const credentials = new EnvCredentialSource(process.env, { requireRef: true });
```

Set `CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_<TYPE>_<KEY>`. For canonical lowercase workspace UUIDs, uppercase the UUID and replace hyphens with underscores. Other IDs use `ID` followed by uppercase hexadecimal UTF-16LE bytes. For a single-workspace development script only, pass `{ singleWorkspaceId: "dev" }` to use legacy names. Requests for any other workspace fail. The `WS_` namespace is reserved.

### Contract Testing Custom Adapters

```ts
import { loadCases, runContractCase } from "@archwayai/connections-sdk/testing";

for (const { case: fixture } of loadCases("./fixtures/my-destination")) {
  await runContractCase(myAdapter, fixture);
}
```

### Check an adapter upgrade

Define an action with `defineActionDestination`. Its schema appears in `describeAdapter`, the same manifest the server returns in the destination catalog. [The rewards example](https://github.com/Archway-AI/archway-connections/blob/main/packages/sdk/src/destination-contract.test.ts) adds an action and verifies consent, payload validation, the outgoing request, retries and reauthorization with synthetic data.

Save a `DestinationContract` for each reviewed release. Use an immutable revision ID, the manifest and the OAuth scopes declared by the integration. Use an empty array for an adapter without OAuth. Supply an authorized inventory of destination IDs, workspace IDs and types, including paused destinations.

```ts
import { describeAdapter } from "@archwayai/connections-sdk";
import { assertDestinationCompatibility } from "@archwayai/connections-sdk/testing";

const candidate = {
  revision: "v2",
  manifest: describeAdapter(myAdapter),
  oauthScopes: ["credits.write"],
};
assertDestinationCompatibility(previous, candidate, [
  { workspaceId: "demo", destinationId: "summer", type: "rewards" },
]);
```

Adding an action requires review because a new fallback can send a previously skipped event. It flags changed credentials, OAuth scopes, ordering, limits, consent, triggers, dynamic fields and any edit to an existing JSON schema. Some compatible schema edits will need review. A failure identifies affected bindings by the previous destination type, even if the inventory contains other types. Use `compareDestinationContracts` to read the same report without throwing on incompatibility. Neither helper needs credential values or configuration.

Run recorded fixtures as well. A structural comparison cannot verify changed mapper code, provider behavior, the completeness of your inventory or whether an account has actually granted the declared scopes.

## Exports

- `@archwayai/connections-sdk` — `DestinationAdapter`, `defineActionDestination`, `describeAdapter`, `parseFilterExpression`, `evaluateFilter`, `formatFilterExpression`, `FilterNodeSchema`, `FilterInputSchema`, `CredentialSource`, `EnvCredentialSource`, `MissingCredentials`, `request`, `redactUrl`, `makeScrubber`, `classifyByStatus`, `sha256Hex`, `toE164`, `regionOf`, and helper types.
- `@archwayai/connections-sdk/testing` — `loadCases`, `recordingFetch`, `runContractCase`, `assertDestinationCompatibility`, `compareDestinationContracts`, and contract and fixture types.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

## Compare match coverage offline

`compareMatchRates(grants, sample)` returns separate treatment and holdout counts for one measurement snapshot. Supply grants from the host's approved inventory. Each grant pins a workspace, provider, region and revision. An exact match is required. Use pseudonymous UUIDs for subjects and provide one observation per person, including missing outcomes. A subject may appear only once across both arms.

Suppression takes precedence over withheld consent. Only eligible people with observable outcomes enter the match-rate denominator. Empty denominators stay unknown. A reported exposure in the holdout, after suppression or without marketing consent fails the comparison. The observed difference is descriptive. The function never authorizes activation and does not contact a provider, establish a regional agreement or independently verify the supplied grants, feedback, exposures or consent. See [the tests](https://github.com/Archway-AI/archway-connections/blob/main/packages/sdk/src/match-report.test.ts).
