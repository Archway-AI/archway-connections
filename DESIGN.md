# Connections design

This app follows the [Archway app design guide](https://github.com/Archway-AI/archway-ui/blob/main/DESIGN.md). Read that first. This file holds only what is true for Connections.

## Today, 27 December 2026

Studio is a Next.js 16.5 app. Its workspace screens use `AppFrame` from `@archwayai/ui/frame`.

- Overview is at `/`. Follow events in `/debugger` and review a website migration in `/migration`.
- The lists at `/sources`, `/destinations` and `/profiles` open detail pages at `/sources/[id]`, `/destinations/[id]` and `/profiles/[id]`.
- In Destinations → Queue, Waiting includes pending and in-progress deliveries. A single destination also has a narrower Pending only filter. Both views of that destination label pending rows Pending and share one retry under Recent deliveries. The lists warn when they reach the latest 100 matches across destinations or 50 on the detail page. They hide previous results while loading and offer a retry on a failed or incomplete read.
- In Destinations → Log, changing the destination, result or event ID immediately hides the previous rows and links. Refreshing the same filters keeps the last successful rows with a notice. Review connection returns after a successful refresh. Each row keeps its event ID, log entry ID and recorded attempt under For developers. A log entry ID is never an attempt number. No order number is inferred from an event ID. The most recent read wins in both Log and the recent log for one destination. A failed first read offers a retry and never counts as an empty result.
- The other workspace screens are `/schemas`, `/audiences`, `/objects`, `/suppressions`, `/metrics`, `/settings` and `/syncs` (warehouse syncs).
- Opening workspace sync drafts or a sync’s draft history focuses that panel. Returning to Syncs from Ad clicks on orders keeps focus on the tab.
- Health checks live at `/healthz` and `/ready`.

Store sign-in (`/auth/store`) and the Console callback (`/auth/callback`) run outside the frame. Sign-in and recovery links, buttons and disclosure summaries have a minimum height of 44 px on phones and touch devices. Studio's auth and frame handlers live at `/api/auth/oidc-discovery`, `/api/auth/oidc-token` and `/api/console/frame`. Workspace API proxy routes live under `/api/studio/*`.

The API server has its own standalone Studio at `/studio` and `/studio/*`. The destination amounts page at `/admin/money` is served without server-side auth and includes its own key field. Depending on configuration, the server accepts either a Console OIDC token or a static `CONNECTIONS_ADMIN_KEY` (mutually exclusive at startup).

## Editing groups

In the Next.js Studio at `/audiences`, operators can edit a group with one supported rule. Keep the saved group name fixed when editing membership. If a group on another page has a visually similar name, retain the rule summary and explain why editing and CSV export are unavailable. Text equality, membership in an available list and an event count over the last 1–90 days are editable. Protected or more complex definitions stay read-only.

The Groups and Lists tabs count the records loaded so far. Each tab can load another 200 records at a time. Keep previously loaded rows available if a request fails. If Lists alone fails, show the earlier list pages as read-only with a retry. Never use those rows for current group rules, exports or pagination. A successful refresh replaces them with the first fresh page. Pause group edits and exports while a group page or a refresh is pending or failed. A CSV confirmation applies only to the group list the operator reviewed. If a refresh starts, ask them to cancel and check the group again. If a group references a list outside the loaded pages, offer Load more lists in that row while pages remain. Keep the editor unavailable until the exact list is loaded. After the last page, show that a missing list is unavailable. On phones, place group actions below the rule so its text has room even when only Export CSV is available. To choose a different list for a rule, load it in Lists before opening the group editor. A name conflict reported by the server keeps editing and export unavailable even after both groups are visible.

Offer exact property edits only for verified text fields with single-line values. Mark leading, trailing and repeated spaces in group names and exact matches with ␣ and explain the marker. Show escaped code points when different Unicode sequences would render identically. Keep the original text in the request. Compare the current and proposed rules against the same data. Show new and lost matches, directly linked journeys and affected active syncs before saving. Explain that other groups can trigger additional journeys. Saving the rule does not refresh exported members immediately. Before downloading a group CSV, confirm that the operator wants saved membership, which can lag behind rule edits and change during download. Static list exports remain direct. Show list names instead of internal IDs. Make invisible characters visible and block ambiguous list choices, including collisions on later pages. Explain that switching to a list limits future edits to list choices. Block rules that an active or paused sync cannot use. Show linked syncs separately from all active syncs exposed during a rebuild. When that second count is positive, require the operator to acknowledge the risk of removals from destinations before saving. Explain why the group stayed unchanged. A change in membership requires another review even when the count stays the same. A renamed, missing or ambiguous list, changed revision or uncertain save requires reloading the group.

When someone uses the keyboard to load more groups or lists below a table, focus the first new row. If no rows were added, keep focus on the button or move it to the last row if the button disappeared. Leave focus alone if the person moved it while waiting.

Groups and Syncs share the same pages. In New sync, let the operator load more groups or retry without losing any fields. Return keyboard focus to the group picker after a successful request unless the operator moved on. Disable choices with similar names and require a new selection if a later page reveals a conflict. For existing syncs, offer to load a missing name while there are more pages. Show “Group unavailable” after the last page. In long lists, search the loaded groups by name and keep the option to load more. Explain which groups need a rebuild or have similar names before the operator starts a sync. Never show the internal group ID as a name.

## Where it is in the code

| Part                       | Path                                                   |
| -------------------------- | ------------------------------------------------------ |
| Overview                   | `apps/studio/src/app/page.tsx`                         |
| Studio layout              | `apps/studio/src/app/layout.tsx`                       |
| Shared styles              | `apps/studio/src/app/globals.css`                      |
| Frame and navigation       | `apps/studio/src/components/StudioShell.tsx`           |
| Console session            | `apps/studio/src/components/StudioProvider.tsx`        |
| OIDC discovery             | `apps/studio/src/app/api/auth/oidc-discovery/route.ts` |
| Code exchange              | `apps/studio/src/app/api/auth/oidc-token/route.ts`     |
| Console frame data         | `apps/studio/src/app/api/console/frame/route.ts`       |
| Studio requests to the API | `apps/studio/src/lib/studio-backend.ts`                |
| Server routes              | `packages/server/src/app.ts`                           |
| Standalone Studio          | `packages/studio/src/render.ts`                        |
| Destination amounts        | `packages/server/src/admin/money-page.ts`              |
| Server settings            | `packages/server/src/config.ts`                        |
| Checking the Console token | `packages/server/src/console-oidc.ts`                  |

## The design for this app

What the shared design asks of this app and not of every app. It is not a list of what exists. That is under Today.

- A store is optional.
- A path from a source to a destination is called a "route" on screen. Its timing is part of it.
- A signed-out account shows how many events signing in will fix, and lists other causes separately.
- New screens start inside `AppFrame`. Do not build a frame here first.
- Show loading, empty and failed states separately. Never show zero when a count failed to load.

## Look at it

Follow [Run](README.md#run) in the README to start the API with `pnpm start`. The local API defaults to `http://127.0.0.1:8787`.

Studio needs Console OIDC for sign-in. For workspace data, point `CONNECTIONS_API_URL` at the API and configure Studio to match the API's auth mode.

In another terminal, run `pnpm --dir apps/studio dev` from the repo root. Open `http://localhost:4450`.

Change this file in the same pull request as the screens.

## Searching profiles

Search Connections opens matching profiles on the People tab, including when the same search is chosen again. It clears the previous directory filters and person preview without closing a pending CSV import. Searching inside People keeps the applied filters. Repeating a failed search tries again. An import refreshes the directory using the current search when it finishes.

## Reviewing sources and destinations

Source settings keep Before and After next to each value on a phone. Delivery filters count destinations within the current search and filters. The list counts waiting deliveries of any age. Health summaries limit waiting to the displayed creation window. Waiting includes pending and in-progress deliveries. The 24-hour acceptance rate counts only accepted and failed deliveries created during that window. Overview labels that same rate. Sent counts destinations that accepted a delivery created in the last 24 hours. Last accepted shows the most recent confirmed acceptance across all dates, or a dash when the time is unknown. The status and time share a full row on phones. Missing summaries leave both counts blank. An unavailable figure affects only its own filter or cell. A measured zero remains visible. The list explains how to see destinations without measurements.
