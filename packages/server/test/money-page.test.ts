import assert from "node:assert/strict";
import { it } from "node:test";
import { moneyPage } from "../src/admin/money-page.ts";

it("serves an uncached admin page with a fresh nonce and same-origin requests only", async () => {
  const response = moneyPage();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /^text\/html; charset=utf-8$/i);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.has("set-cookie"), false);
  const policy = response.headers.get("content-security-policy")!;
  const directives = policy.split(";").map((part) => part.trim());
  for (const directive of ["default-src 'none'", "connect-src 'self'", "frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'"]) {
    assert.ok(directives.includes(directive), directive);
  }
  const html = await response.text();
  const nonce = html.match(/<script nonce="([^"]+)">/)?.[1];
  assert.ok(nonce);
  assert.ok(html.includes(`<style nonce="${nonce}">`));
  assert.ok(directives.includes(`script-src 'nonce-${nonce}'`));
  assert.ok(directives.includes(`style-src 'nonce-${nonce}'`));
  assert.ok(!moneyPage().headers.get("content-security-policy")!.includes(nonce));
});
