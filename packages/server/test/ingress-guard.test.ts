import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isBotUserAgent } from "../src/ingress-guard.ts";

describe("isBotUserAgent", () => {
  it("detects crawler and headless bot signatures case-insensitively", () => {
    const bots = [
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "GOOGLEBOT",
      "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
      "Mozilla/5.0 (compatible; YandexBot/3.0)",
      "Baiduspider+(+http://www.baidu.com/search/spider.htm)",
      "DuckDuckBot/1.0",
      "Yahoo! Slurp",
      "facebookexternalhit/1.1",
      "Twitterbot/1.0",
      "LinkedInBot/1.0",
      "SemrushBot/7~bl",
      "AhrefsBot/7.0",
      "MJ12bot/v1.4.8",
      "DotBot/1.2",
      "PetalBot",
      "Bytespider",
      "Mozilla/5.0 HeadlessChrome/124.0.0.0",
      "PhantomJS/2.1.1",
      "Puppeteer-Runner",
      "Playwright/1.48",
      "Chrome-Lighthouse",
      "Uptimebot/1.0",
      "Pingdom.com_bot_version_1.4",
      "DatadogHQ-Synthetics",
    ];
    for (const ua of bots) {
      assert.equal(isBotUserAgent(ua), true, `expected bot UA: ${ua}`);
    }
  });

  it("allows empty values and standard browser or HTTP user agents", () => {
    const allowed = [
      null,
      undefined,
      "",
      "   ",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
      "curl/8.7.1",
    ];
    for (const ua of allowed) {
      assert.equal(isBotUserAgent(ua), false, `expected non-bot UA: ${String(ua)}`);
    }
  });
});
