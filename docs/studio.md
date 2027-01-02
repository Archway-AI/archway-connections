# Connections Studio

`@archwayai/connections-studio` (`packages/studio`) is the standalone operator UI for Connections. It is a Tier 1 surface for `archway.console-app.v1`, and it can run inside a Console frame (`archway.console-frame.v1`).

The Node.js package depends on `@archwayai/connections-links` and `@archwayai/connections-spec`. It serves one HTML document with a JSON config block, a script, and a stylesheet. A fresh nonce protects the inline script and styles. The page uses the Admin API on the same origin, at `/admin/v1` by default.

## Mounting

```ts
import { createStudioRouter } from "@archwayai/connections-studio";

const studio = createStudioRouter({
  apiBase: "/admin/v1",                              // default
  frameAncestors: ["https://console.example.com"],   // optional, embed mode only
});
app.get("/studio", (c) => studio.fetch(c.req.raw));
app.get("/studio/*", (c) => studio.fetch(c.req.raw));
```

The router answers GET and HEAD for every path under the mount. Other methods get 405. It reads:

- `?embed=1`: hides the standalone header for Console or Shopify App Bridge hosts.
- `?workspace=<slug-or-uuid>`: prefills the connect form. Anything else is dropped.
- `?tab=<tab>` or the last path segment (`/studio/journeys`): opens that tab first.

`renderStudioHtml(opts)` returns `{ html, headers, nonce }`. `studioResponse(opts)` returns a Fetch `Response`.

## Security model

Response headers:

| Header | Value |
| --- | --- |
| Content-Security-Policy | `default-src 'none'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; script-src 'nonce-…'; style-src 'nonce-…'` |
| Cache-Control | `private, no-store` |
| X-Content-Type-Options | `nosniff` |
| X-Frame-Options | `DENY` |
| Referrer-Policy | `no-referrer` |

The nonce is `randomBytes(18).toString("base64")`, new on every response.

Framing is refused by default. Embed mode alone only hides the header, and the page still cannot be framed. To let a Console frame it, pass `frameAncestors` (https origins only). Then `frame-ancestors` lists those origins and `X-Frame-Options` is left out, because it cannot name an allowlist.

API data never becomes markup. Every view builds DOM through `el()` and `svg()` in `src/dom.ts`. These set text nodes and checked attributes only. They refuse `on*` handlers, `style` and URLs that are not same-origin or https. A test scans every file in `packages/studio/src` for markup sinks, browser storage and dynamic code. Another test boots the real page script in a DOM that throws on any markup sink, feeds it hostile event names, and checks they stay text.

Credentials stay in JavaScript memory:

- The admin key or Console OIDC JWT lives in one closure. It goes out only as `Authorization: Bearer`.
- Requests use `mode: "same-origin"`, `credentials: "omit"`, `cache: "no-store"` and `redirect: "error"`.
- Nothing is written to localStorage, sessionStorage, cookies or URLs.
- The credential is dropped on Disconnect, on `pagehide`, and on any 401.
- The connect form is disabled outside a secure context (HTTPS or loopback).

## Console frame contract

The repository has no written `archway.console-frame.v1` message contract yet. The Studio implements this minimal one. Change it in `src/app.ts` if the Console defines another.

- The Studio posts `{ schema: "archway.console-frame.v1", type: "ready" }` to each allowed origin once it listens.
- The host posts `{ schema, type: "session", workspace, token }`. The Studio connects with it.
- The host posts `{ schema, type: "end_session" }`. The Studio disconnects.
- Messages count only when `event.source` is the parent window and `event.origin` is in `frameAncestors`.

## Route map

| Surface | Admin API routes |
| --- | --- |
| Events & orders | `GET /workspaces/:ws/events`, `GET …/log`, `GET …/orders/:orderId/trace`, `GET …/engine-rejections`, `GET …/order-attribution`, `GET …/sources` |
| Destinations & money | `GET /destinations/catalog`, `GET …/destinations`, `GET …/destinations/:id/health`, `POST …/destinations/:id/test-send`, `POST …/destinations/:id/replay`, `GET …/destination-money`, `POST …/destinations/:id/money`, `GET …/analytics/overview` |
| Governance | `GET`/`PUT …/tracking-plans`, `GET …/tracking-plans/violations`, `GET …/log?status=blocked_consent`, `GET`/`POST …/erasures` |
| Audiences | `GET …/cdp/data-graph`, `GET`/`POST …/cdp/audiences`, `POST …/cdp/audiences/compile`, `POST …/cdp/audiences/:id/explain`, `GET`/`POST …/cdp/lists`, `GET …/cdp/lists/:id/members`, `POST …/cdp/lists/:id/members/add` and `/remove`, `GET …/cdp/profiles`, `GET …/cdp/audience-syncs`, `GET …/cdp/cohort-outbox` |
| Journeys | `GET …/cdp/journeys`, `POST …/cdp/journeys/simulate`, `GET …/cdp/journeys/:id/runs`, `PATCH …/cdp/journeys/:id/nodes/:nodeId/status` |
| Also typed | `GET …/retl/syncs`, `POST …/retl/syncs/:id/run`, `GET …/config/export`, `POST …/config/validate`, `POST …/config/diff` |

`StudioApiClient` wraps every route above. It works in Node and in the page. Errors are `StudioApiError` values with a `code` that callers branch on: `unauthorized`, `forbidden`, `not_found`, `cdp_disabled`, `conflict`, `invalid_request`, `rate_limited`, `server_error`, `network`, `invalid_response`.

Behavior to know:

- **CDP off.** With `CONNECTIONS_CDP_ENABLED=0` the server does not mount the `/cdp` routes, so collection reads answer 404. The client reports these as `cdp_disabled`. The Audiences and Journeys tabs then show an "Optional CDP disabled" state instead of an error. A 404 on one item (for example an unknown audience) stays `not_found`.
- **Money.** A preview returns a `revision`. Apply sends it back. The server answers 409 `stale_preview` when anything changed since the preview, and 409 `unsettled_deliveries` while deliveries are in flight. The Studio then asks for a new preview. This replaces the separate `/admin/money` page.
- **Test send.** It is always a dry run. The Studio never sends `live`.
- **Replay.** It needs a confirmation. Mode `all` also needs the destination name typed in.
- **Erasure.** It needs `ERASE` typed in.
- **Node status.** Moving a tile to `live` needs the node id typed in. Tiles with outside effects (sends, coupons, webhooks, governed actions) carry a stronger warning.

## Client architecture

- `src/api-client.ts`: the typed Admin API client, shared by Node and the page.
- `src/model/`: pure logic with unit tests.
  - `audience-builder.ts`: builder tree to and from `audience-ir/1`. It enforces the server's identifier rules and its depth, node, list and subquery bounds.
  - `journey-layout.ts`: column layout for a JourneyGraph, loop-edge detection, the live-status warning and the virtual-clock timeline.
  - `tracking-plan.ts`: mirrors the server's `parseTrackingPlan`. A differential test feeds both the same documents.
  - `order-trace.ts`: trust lanes, per-event deliveries, consent verdicts and day grouping.
  - `operations.ts`: event stream merge and filter, health cards, reconciliation and the replay window.
- `src/views/`: one renderer per surface, built on `src/dom.ts`.
- `src/app.ts`: the shell (connect form, session, tabs, theme, embed handshake).
- `src/bundle.ts`: strips types with Node's own stripper, wires the modules by name, and writes `src/client-bundle.generated.ts`. The bundler accepts named imports from relative `.ts` files. It resolves `@archwayai/connections-spec` to the money helpers in `packages/spec/src/money.ts`.

The design tokens in `src/tokens.ts` are Archway New v3 Warm Stone, in light and dark. The theme follows the system and can be switched in the header.

## Gaps and choices

- **Reconciliation.** The server has no `/reconciliation` route. The reconciliation and signal quality card is computed from `GET /analytics/overview` and per-destination health.
- **Push events.** The server has no event stream endpoint, so the inspector polls every 5 seconds behind an `EventFeed` interface. A push transport needs a server-issued stream ticket, because `EventSource` cannot send an Authorization header and the Studio never puts a credential in a URL.
- **Journey graphs.** No route returns a saved journey's graph or its node statuses. The canvas edits graph JSON locally, starting from a sample that uses all 12 tile types. Status changes apply to the journey chosen in the saved journeys table. The canvas shows only the statuses changed in the current session.

## Verify a Studio change

The [API server](../packages/server/src/app.ts) mounts `@archwayai/connections-studio` at `/studio` and `/studio/*`. The [Next.js app](../apps/studio/package.json) has its own screens and build.

Use a [source checkout](../CONTRIBUTING.md#local-workflow) with the workspace dependencies installed. Run the commands for the Studio you changed from the repository root.

### Studio served by the API

If you changed the browser code in `packages/studio/src`, regenerate the bundled script. Include the updated `client-bundle.generated.ts` in your change.

```sh
node packages/studio/src/bundle.ts --write
```

Run the unit tests, build the packages, and verify the archives.

```sh
pnpm test:unit
pnpm build
pnpm pack:check
```

The render test compares the generated script with the client source. The package check imports the router and renders the page from the unpacked archive.

### Next.js Studio

For changes in `apps/studio`, run the app checks and verify the standalone build.

```sh
pnpm --dir apps/studio typecheck
pnpm --dir apps/studio test
pnpm --dir apps/studio build
node scripts/check-single-host-deploy.mjs --verify-studio-stage
```

See [the local preview instructions](../DESIGN.md#look-at-it) for sign-in setup and the development server.
