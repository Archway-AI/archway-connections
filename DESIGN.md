# Connections design

This app follows the [Archway app design guide](https://github.com/Archway-AI/archway-ui/blob/main/DESIGN.md). Read that first. This file holds only what is true for Connections.

## Today, 22 December 2026

- One admin page, `/admin/money`, with its own key field. There are no other screens and no frame.
- The server accepts a Console token.

## Where it is in the code

| Part                       | Path                                  |
| -------------------------- | ------------------------------------- |
| Server settings            | `packages/server/src/config.ts`       |
| Checking the Console token | `packages/server/src/console-oidc.ts` |

## The design for this app

What the shared design asks of this app and not of every app. It is not a list of what exists. That is under Today.

- A store is optional.
- A path from a source to a destination is called a "route" on screen. Its timing is part of it.
- A signed-out account shows how many events signing in will fix, and lists other causes separately.
- New screens start inside `AppFrame`. Do not build a frame here first.

## Look at it

`pnpm dev`. See "Run" in the README.

Change this file in the same pull request as the screens.
