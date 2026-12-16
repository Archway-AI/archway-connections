import { AnalyticsBrowser } from "@segment/analytics-next";

export async function collect({ host, writeKey, inline }) {
  const settings = inline
    ? { cdnSettings: { metrics: { sampleRate: 0 }, integrations: { "Segment.io": { apiKey: writeKey } } } }
    : { cdnURL: host };
  const [analytics] = await AnalyticsBrowser.load({ writeKey, ...settings }, {
    integrations: { "Segment.io": { apiHost: new URL(host).host + "/v1", protocol: "http" } },
  });
  const context = { consent: { categoryPreferences: { Advertising: false, Analytics: true } } };
  await analytics.page("Catalog", "Books", {}, { context });
  await analytics.identify("reader", { firstName: "Test" }, { context });
  await analytics.group("library", { plan: "local" }, { context });
  await analytics.track("Book Selected", { quantity: 2 }, { context, integrations: { Klaviyo: false } });
}
