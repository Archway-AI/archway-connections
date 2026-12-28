// Server side: renders the Studio as one self-contained document with a fresh CSP nonce per response.

import { instrumentSans } from "@archwayai/connections-links";
import { randomBytes } from "node:crypto";
import { CLIENT_BUNDLE } from "./client-bundle.generated.ts";
import { isStudioTab } from "./tabs.ts";
import type { StudioTab } from "./tabs.ts";
import { STUDIO_CSS } from "./tokens.ts";

export interface StudioRenderOptions {
  /** `archway.console-frame.v1` embed: hides the standalone header. */
  readonly embed?: boolean;
  readonly initialTab?: StudioTab;
  /** Prefills the connect form. Must be a slug or UUID; anything else is dropped. */
  readonly defaultWorkspace?: string;
  /** Same-origin path of the Admin API. Defaults to `/admin/v1`. */
  readonly apiBase?: string;
  /**
   * Console origins (https only) allowed to frame the Studio in embed mode and to post it a session.
   * Without this, embed mode still answers `frame-ancestors 'none'`: it hides chrome but cannot be framed.
   */
  readonly frameAncestors?: readonly string[];
}

export interface RenderedStudio {
  readonly html: string;
  readonly headers: Record<string, string>;
  readonly nonce: string;
}

const WORKSPACE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{1,62}$/;
const API_BASE_RE = /^\/(?!\/)[A-Za-z0-9._~/-]*$/;
const ORIGIN_RE = /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;

/** Characters that must not appear raw inside a script element: `<`, `>`, `&`, LINE SEPARATOR, PARAGRAPH SEPARATOR. */
const SCRIPT_UNSAFE = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, "g");

/** JSON safe to place inside a script element. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(SCRIPT_UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function studioHeaders(nonce: string, frameAncestors: readonly string[] = []): Record<string, string> {
  const framed = frameAncestors.length > 0;
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": [
      "default-src 'none'",
      "connect-src 'self'",
      `frame-ancestors ${framed ? frameAncestors.join(" ") : "'none'"}`,
      "base-uri 'none'",
      "form-action 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      "font-src data:",
    ].join("; "),
    "X-Content-Type-Options": "nosniff",
    // X-Frame-Options cannot name an allowlist; when a Console origin may frame the page, CSP frame-ancestors decides alone.
    ...(framed ? {} : { "X-Frame-Options": "DENY" }),
    "Referrer-Policy": "no-referrer",
  };
}

export function renderStudioHtml(opts: StudioRenderOptions = {}): RenderedStudio {
  const apiBase = opts.apiBase ?? "/admin/v1";
  if (!API_BASE_RE.test(apiBase)) throw new TypeError("apiBase must be a same-origin path such as /admin/v1");
  const embed = opts.embed === true;
  const origins = embed ? [...(opts.frameAncestors ?? [])] : [];
  for (const origin of origins) if (!ORIGIN_RE.test(origin)) throw new TypeError(`frameAncestors entries must be https origins, got ${origin}`);
  const config = {
    apiBase,
    embed,
    initialTab: isStudioTab(opts.initialTab) ? opts.initialTab : "inspector",
    defaultWorkspace: opts.defaultWorkspace && WORKSPACE_RE.test(opts.defaultWorkspace) ? opts.defaultWorkspace : "",
    frameOrigins: origins,
  };
  const nonce = randomBytes(18).toString("base64");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Connections Studio</title>
<style nonce="${nonce}">${instrumentSans}${STUDIO_CSS}</style>
</head>
<body${embed ? ` class="embed"` : ""}>
<div id="studio-root"><noscript><p class="wrap">Connections Studio needs JavaScript.</p></noscript></div>
<script type="application/json" id="studio-config" nonce="${nonce}">${scriptJson(config)}</script>
<script nonce="${nonce}">${CLIENT_BUNDLE}</script>
</body>
</html>
`;
  return { html, headers: studioHeaders(nonce, origins), nonce };
}

/** A ready Fetch Response, for `app.get("/studio", (c) => studioResponse({ ... }))`. */
export function studioResponse(opts: StudioRenderOptions = {}): Response {
  const { html, headers } = renderStudioHtml(opts);
  return new Response(html, { status: 200, headers });
}

export interface StudioRouterOptions {
  readonly apiBase?: string;
  readonly frameAncestors?: readonly string[];
}

/**
 * A Fetch handler for every path under the Studio mount. Reads `?embed=1`, `?workspace=` and the tab from
 * `?tab=` or the last path segment (`/studio/journeys`). Mount with `app.mount("/studio", router.fetch)` or
 * `app.get("/studio/*", (c) => router.fetch(c.req.raw))`.
 */
export function createStudioRouter(options: StudioRouterOptions = {}): { readonly fetch: (request: Request) => Response } {
  return {
    fetch(request: Request): Response {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(JSON.stringify({ error: "method_not_allowed" }), {
          status: 405,
          headers: { Allow: "GET, HEAD", "Content-Type": "application/json", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
        });
      }
      const url = new URL(request.url);
      const lastSegment = url.pathname.split("/").filter(Boolean).at(-1);
      const tab = url.searchParams.get("tab") ?? lastSegment;
      const { html, headers } = renderStudioHtml({
        apiBase: options.apiBase,
        embed: url.searchParams.get("embed") === "1",
        frameAncestors: options.frameAncestors,
        initialTab: isStudioTab(tab) ? tab : undefined,
        defaultWorkspace: url.searchParams.get("workspace") ?? undefined,
      });
      return new Response(request.method === "HEAD" ? null : html, { status: 200, headers });
    },
  };
}
