import { visitorStyle } from "@archwayai/connections-links";
import type { Context } from "hono";
import { accepts } from "hono/accepts";

const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>This link is not available</title>
<style>
  ${visitorStyle}
  main{max-width:688px}
</style>
<header aria-hidden="true"></header>
<main>
  <h1>This link is not available</h1>
  <p>The page may have moved or the link may have expired.</p>
</main>
</html>`;

export function unavailableLink(context: Context) {
  context.header("vary", "Accept", { append: true });
  const type = accepts(context, {
    header: "Accept",
    supports: ["application/json", "text/html"],
    default: "application/json",
  });
  if (type !== "text/html") return context.json({ error: "not_found" }, 404);
  return context.html(page, 404, {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; frame-ancestors 'none'",
  });
}
