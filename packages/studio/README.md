# @archwayai/connections-studio

Self-contained Apache-2.0 operator Studio for Archway Connections. It is one self-contained HTML document with a fresh CSP nonce per response, and it talks only to the Connections Admin API on the same origin.

Five surfaces: live event inspector and order trace; destinations, money and replay; governance (tracking plans, violations, consent audit, erasures); the visual AudienceIR builder with lists and cohort sync; and the journey canvas with the 30-day virtual-clock simulator.

```ts
import { createStudioRouter } from "@archwayai/connections-studio";

const studio = createStudioRouter({ frameAncestors: ["https://console.example.com"] });
app.get("/studio", (c) => studio.fetch(c.req.raw));
app.get("/studio/*", (c) => studio.fetch(c.req.raw));
```

The npm package includes the compiled page. To edit the client, use a source checkout. The [Studio guide](https://github.com/Archway-AI/archway-connections/blob/main/docs/studio.md) covers the security model, routes, and how to rebuild and test the page.
