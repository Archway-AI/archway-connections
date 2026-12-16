# Direct collection with Segment browser and Node SDKs

This optional check uses the published SDKs, a headless Chromium browser, the Archway HTTP collector and a temporary PostgreSQL 18 database. It creates synthetic sources without destinations. No Segment account or vendor credentials are needed.

## Run

Start with a built Connections checkout (`pnpm install --frozen-lockfile` and `pnpm build`) on Node 24 or 26. Set `TEST_DATABASE_ADMIN_URL` to a disposable PostgreSQL 18 cluster on `127.0.0.1` with permission to create and drop test databases. Use a URL without query parameters. Run these commands from the repository root.

Install the test tools in a fresh temporary directory. The npm install is the only step that needs a registry.

```sh
export SEGMENT_FIXTURE_DIR="$(mktemp -d)"
(
  cd "$SEGMENT_FIXTURE_DIR" || exit 1
  npm install --ignore-scripts --no-audit --no-fund --save-exact \
    @segment/analytics-next@1.84.4 @segment/analytics-node@3.1.0 \
    esbuild@0.28.2 playwright-core@1.66.0
)
```

Set `CHROMIUM_PATH` to an installed Chrome, Chromium or chrome-headless-shell executable. Omit it if Playwright's matching headless shell is already installed. Run the check offline.

```sh
node --test scripts/segment-compat/web/probe.mjs
```

## What the check proves

- [Analytics Node](https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/server/node) receives the collector origin as `host` and a dedicated server write key. Its HTTP client permits only the loopback batch URL and refuses redirects. Seven calls cover identify, group, alias, page, screen and two copies of one order. The collector acknowledges one duplicate. PostgreSQL holds six events with the original message ID preserved for deduplication.
- [Analytics.js](https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/website/javascript/custom-proxy) loads from a local bundle in a fresh browser context per run. [The example](browser.mjs) uses a public pixel key for either inline settings or settings fetched from Archway. Set the browser's `apiHost` to the collector host plus `/v1` and `cdnURL` to its origin for local settings. The explicit HTTP protocol is for loopback only. Use HTTPS outside this test.
- The site and collector have different origins. Chromium performs real preflights, routes non-loopback traffic to a blocked proxy and disables external hostname resolution. The test fails on unexpected browser request origins. For each settings mode, the listener replaces a successful track response with a 503 after commit. The SDK retries with `X-Retry-Count` and the collector recognizes the duplicate. PostgreSQL retains four events per visitor, with one anonymous ID, the signed-in user, analytics consent and the Klaviyo opt-out.

The check covers the pinned SDK versions and local ingestion through storage. It does not exercise remote device plugins or vendor delivery.
