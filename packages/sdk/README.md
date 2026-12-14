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

### Contract Testing Custom Adapters

```ts
import { loadCases, runContractCase } from "@archwayai/connections-sdk/testing";

for (const { case: fixture } of loadCases("./fixtures/my-destination")) {
  await runContractCase(myAdapter, fixture);
}
```

## Exports

- `@archwayai/connections-sdk` — `DestinationAdapter`, `defineActionDestination`, `describeAdapter`, `parseFilterExpression`, `evaluateFilter`, `formatFilterExpression`, `FilterNodeSchema`, `FilterInputSchema`, `CredentialSource`, `EnvCredentialSource`, `MissingCredentials`, `request`, `redactUrl`, `makeScrubber`, `classifyByStatus`, `sha256Hex`, `toE164`, `regionOf`, and helper types.
- `@archwayai/connections-sdk/testing` — `loadCases`, `recordingFetch`, `runContractCase`, and fixture types.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
