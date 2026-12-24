# @archwayai/connections-studio

Zero-dependency Apache-2.0 operator Studio for Archway Connections. It is one self-contained HTML document with a fresh CSP nonce per response, and it talks only to the Connections Admin API on the same origin.

Five surfaces: live event inspector and order trace; destinations, money and replay; governance (tracking plans, violations, consent audit, erasures); the visual AudienceIR builder with lists and cohort sync; and the journey canvas with the 30-day virtual-clock simulator.

```ts
import { createStudioRouter } from "@archwayai/connections-studio";

const studio = createStudioRouter({ frameAncestors: ["https://console.example.com"] });
app.get("/studio", (c) => studio.fetch(c.req.raw));
app.get("/studio/*", (c) => studio.fetch(c.req.raw));
```

The client code is typed TypeScript in `src/app.ts`, `src/dom.ts`, `src/views/` and `src/model/`. `src/bundle.ts` builds it into `src/client-bundle.generated.ts`. After you change client code, run:

```sh
node packages/studio/src/bundle.ts --write
```

The tests fail when the generated bundle is stale. See [docs/studio.md](../../docs/studio.md) for the security model, the route map and the integration steps.
