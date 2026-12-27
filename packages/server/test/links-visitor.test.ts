import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { unavailableLink } from "../src/links/unavailable.ts";
import { isCountedClick, withIncomingClickIds } from "../src/links/visitor.ts";

const add = (stored: string, query: string): string => withIncomingClickIds(stored, new URLSearchParams(query));

it("keeps the JSON 404 for API clients and serves a generic 404 to browsers", async () => {
  const app = new Hono().get("/l/:code", unavailableLink);
  const browser = await app.request("/l/sample", { headers: { Accept: "text/html, */*;q=0.8" } });
  assert.equal(browser.status, 404);
  assert.match(browser.headers.get("content-type") ?? "", /^text\/html/);
  assert.match(await browser.text(), /This link is not available/);
  const api = await app.request("/l/sample", { headers: { Accept: "application/json, text/html;q=0" } });
  assert.equal(api.status, 404);
  assert.deepEqual(await api.json(), { error: "not_found" });
});

describe("withIncomingClickIds", () => {
  it("adds allowlisted click IDs and nothing else", () => {
    assert.equal(
      add("https://shop.example/p?utm_source=x", "fbclid=abc&stitch_token=secret&platform=web&coupon=1&gclid=g-1"),
      "https://shop.example/p?utm_source=x&fbclid=abc&gclid=g-1",
    );
  });

  it("keeps the name as sent and the first non-empty value of each name", () => {
    assert.equal(add("https://shop.example/p", "ScCid=first&sccid=second"), "https://shop.example/p?ScCid=first");
    assert.equal(add("https://shop.example/p", "gclid=&gclid=real&GCLID=later"), "https://shop.example/p?gclid=real");
  });

  it("returns the stored URL when the request has no click ID", () => {
    const stored = "https://shop.example/p?sig=a%2fb+c&fbclid=old#top";
    for (const query of ["", "utm_source=x&stitch_token=t", "fbclid="]) assert.equal(add(stored, query), stored);
  });

  it("replaces a stored click ID of the same name, however it is written, and no other one", () => {
    assert.equal(
      add("https://shop.example/p?FbClid=old&a=1&fbc%6Cid=older&gclid=kept", "fbclid=new"),
      "https://shop.example/p?a=1&gclid=kept&fbclid=new",
    );
  });

  it("keeps every other byte of a signed query and of the fragment", () => {
    const stored = "https://shop.example/a%20b?Expires=1&Signature=a%2fB%3D+~*!&empty=&flag#frag?x=1&fbclid=in-fragment";
    assert.equal(
      add(stored, "fbclid=new"),
      "https://shop.example/a%20b?Expires=1&Signature=a%2fB%3D+~*!&empty=&flag&fbclid=new#frag?x=1&fbclid=in-fragment",
    );
  });

  it("starts the query before the fragment", () => {
    assert.equal(add("https://shop.example/#/route?a=1", "fbclid=1"), "https://shop.example/?fbclid=1#/route?a=1");
    assert.equal(add("https://shop.example/p?", "fbclid=1"), "https://shop.example/p?fbclid=1");
  });

  it("encodes the incoming value", () => {
    assert.equal(
      add("https://shop.example/p", `fbclid=${encodeURIComponent('a&b=c#d "<e>')}`),
      "https://shop.example/p?fbclid=a%26b%3Dc%23d%20%22%3Ce%3E",
    );
  });

  it("returns the stored URL when the result is longer than 2048 characters", () => {
    const stored = "https://shop.example/p";
    const room = 2048 - `${stored}?fbclid=`.length;
    assert.equal(add(stored, `fbclid=${"a".repeat(room)}`).length, 2048);
    assert.equal(add(stored, `fbclid=${"a".repeat(room + 1)}`), stored);
  });
});

const counted = (headers: Record<string, string>, method = "GET"): boolean => isCountedClick(method, (name) => headers[name]);
const agent = (userAgent: string): boolean => counted({ "user-agent": userAgent });

const PEOPLE: ReadonlyArray<readonly [string, string]> = [
  ["Instagram", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 341.0.0.29.93 (iPhone14,5; iOS 17_5; en_US; en; scale=3.00; 1170x2532; 612345678)"],
  ["Facebook", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/469.0.0.45.107;FBBV/612345678;FBDV/iPhone14,5;FBMD/iPhone;FBSN/iOS;FBSV/17.5]"],
  ["TikTok", "Mozilla/5.0 (Linux; Android 13; SM-S918B Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 Mobile Safari/537.36 musical_ly_2023501030 JsSdk/1.0 NetType/WIFI Channel/googleplay AppName/musical_ly app_version/35.1.3 ByteLocale/en BytedanceWebview/d8a21c6"],
  ["Pinterest", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [Pinterest/iOS]"],
  ["LinkedIn", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [LinkedInApp]/9.29.8844"],
  ["Snapchat", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Snapchat/12.95.0.42 (like Safari/8618.2.12.11.6, panda)"],
  ["X", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Twitter for iPhone/10.48"],
  ["a CUBOT phone", "Mozilla/5.0 (Linux; Android 11; CUBOT P40) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"],
  ["desktop Chrome", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"],
];

const FETCHERS: readonly string[] = [
  "Pinterest/0.2 (+https://www.pinterest.com/bot.html)",
  "Mozilla/5.0 (compatible; Embedly/0.2; +http://support.embed.ly/)",
  "Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)",
  "axios/1.7.9",
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
  "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
  "TelegramBot (like TwitterBot)",
  "Mozilla/5.0 (compatible; Pinterestbot/1.0; +http://www.pinterest.com/bot.html)",
  "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
  "Slack-ImgProxy (+https://api.slack.com/robots)",
  "WhatsApp/2.23.20.0 A",
  "Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5 skype-url-preview@microsoft.com",
  "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
  "meta-externalfetcher/1.1",
  "AdsBot-Google (+http://www.google.com/adsbot.html)",
  "Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)",
  "Mediapartners-Google",
  "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 (compatible; GoogleOther)",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/103.0.5060.134 Safari/537.36 BingPreview/1.0b",
  "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
  "Snap URL Preview Service; bot; snapchat; https://developers.snap.com/robots",
  "Mozilla/5.0 (compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app)",
  "curl/8.7.1",
  "Wget/1.24.5",
  "python-requests/2.32.3",
  "Go-http-client/2.0",
];

describe("isCountedClick", () => {
  for (const [name, userAgent] of PEOPLE) {
    it(`counts ${name}`, () => assert.equal(agent(userAgent), true));
  }

  it("counts a request with no user agent", () => assert.equal(counted({}), true));

  it("does not count crawlers, link previews and command-line clients", () => {
    for (const userAgent of FETCHERS) assert.equal(agent(userAgent), false, userAgent);
  });

  it("does not count a HEAD request", () => assert.equal(counted({}, "HEAD"), false));

  it("does not count a speculative load", () => {
    for (const header of ["sec-purpose", "purpose", "x-purpose", "x-moz"]) {
      for (const value of ["prefetch", "Prefetch;prerender", "PRERENDER", "preview"]) {
        assert.equal(counted({ [header]: value }), false, `${header}: ${value}`);
      }
    }
  });
});
