import assert from "node:assert/strict";
import { test } from "node:test";
import { applyConsentGate, consentFromCategories, consentStatement, effectiveScope, hasStatedConsent, isUnreadableConsent, parseEvent, toCanonicalInput, withoutAdFields, withoutAdIdParams } from "./index.ts";
import type { ConsentScope } from "./index.ts";

const touch = { id: "tch_0123456789abcdef", at: "2026-01-02T03:04:05Z", landing_path: "/products/example", referrer_origin: "https://ads.example.test" };
const campaign = { source: "example", medium: "paid", name: "spring", content: "c1", term: "t1", utm_id: "u1", ad_id: "ad_1", adset_id: "set-2", campaign_id: "cmp3", placement: "feed" };
const pageUrl = "https://shop.example.test/p?utm_source=example&ad_id=1&fbadid=2&tw_adid=3&adset_id=4&campaign_id=5&placement=feed&utm_id=6&keep=1&gclid=g";

function parse(context: object, extra: object = {}) {
  const parsed = parseEvent({ event_id: "evt_00000001", event_name: "page_view", occurred_at: "2026-01-02T03:04:05Z", context, ...extra });
  assert.ok(parsed.ok, JSON.stringify(parsed));
  return parsed.event;
}

test("an event from an old sender parses exactly as before", () => {
  const event = parse({ campaign: { source: "example", medium: "paid" }, page_url: "https://shop.example.test/" });
  assert.deepEqual(event.context.campaign, { source: "example", medium: "paid" });
  assert.equal(event.context.touch, undefined);
  assert.equal("touch" in event.context, false);
});

test("a valid touch and ad fields are kept", () => {
  const event = parse({ campaign, touch });
  assert.deepEqual(event.context.campaign, campaign);
  assert.deepEqual(event.context.touch, touch);
});

test("a bad ad id is dropped and the event is kept", () => {
  const event = parse({ campaign: { ...campaign, ad_id: "{{ad.id}}", adset_id: "x".repeat(65), campaign_id: 12, utm_id: { a: 1 }, placement: "p".repeat(300) } });
  // A dropped value is `undefined`. It is gone once the event is stored as JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(event.context.campaign)), { source: "example", medium: "paid", name: "spring", content: "c1", term: "t1" });
  for (const key of ["ad_id", "adset_id", "campaign_id", "utm_id", "placement"] as const) assert.equal(event.context.campaign?.[key], undefined, key);
});

test("a malformed touch is dropped as a whole and the event is kept", () => {
  for (const bad of [{ ...touch, at: "yesterday" }, { ...touch, id: "" }, "touch", [], { at: touch.at }]) {
    const event = parse({ campaign: { source: "example" }, touch: bad });
    assert.equal(event.context.touch, undefined);
    assert.deepEqual(event.context.campaign, { source: "example" });
  }
});

test("the gate keeps ad fields at analytics and marketing, and removes them at unknown and denied", () => {
  const event = parse({ campaign, touch, page_url: pageUrl, referrer: pageUrl }, { properties: { touches: [{ ad_id: "ad_1" }], touches_truncated: true, visitor_id: "v_own" } });
  for (const scope of ["analytics", "marketing"] as ConsentScope[]) {
    const gated = applyConsentGate(event, scope);
    assert.deepEqual(gated.context.campaign, campaign, scope);
    assert.deepEqual(gated.context.touch, touch, scope);
    assert.equal(gated.context.page_url?.includes("ad_id=1"), true, scope);
    assert.deepEqual(gated.properties, event.properties, scope);
  }
  for (const scope of ["unknown", "denied"] as ConsentScope[]) {
    const gated = applyConsentGate(event, scope);
    assert.deepEqual(gated.context.campaign, { source: "example", medium: "paid", name: "spring", content: "c1", term: "t1" }, scope);
    assert.equal("touch" in gated.context, false, scope);
    assert.equal(gated.context.page_url, "https://shop.example.test/p?utm_source=example&keep=1");
    assert.equal(gated.context.referrer, gated.context.page_url);
    assert.deepEqual(gated.properties, event.properties, `${scope}: the sender's own properties are as before`);
  }
});

test("at analytics the click-id parameters still go and the ad ids stay; a campaign of only ad fields leaves no campaign", () => {
  const gated = applyConsentGate(parse({ page_url: pageUrl }), "analytics");
  assert.equal(gated.context.page_url, "https://shop.example.test/p?utm_source=example&ad_id=1&fbadid=2&tw_adid=3&adset_id=4&campaign_id=5&placement=feed&utm_id=6&keep=1");
  const bare = applyConsentGate(parse({ campaign: { ad_id: "ad_1" } }), "unknown");
  assert.equal("campaign" in bare.context, false);
});

test("withoutAdIdParams matches names without case and keeps the fragment", () => {
  assert.equal(withoutAdIdParams("https://x.test/p?AD_ID=1&a=b#frag"), "https://x.test/p?a=b#frag");
  assert.equal(withoutAdIdParams("https://x.test/p?ad_id=1"), "https://x.test/p");
  assert.equal(withoutAdIdParams("https://x.test/p?a=b"), "https://x.test/p?a=b");
});

// The body shape the Pixel's Shopify encoder emits: ad fields and touch next to the campaign, inside context.archway.
const pixelBody = (archway: object = {}, context: object = {}) => ({
  event_id: "evt_pixel_0001", name: "page_viewed", timestamp: "2026-01-02T03:04:05.000Z", clientId: "cid_test", sessionId: "sess_test",
  context: {
    document: { characterSet: "UTF-8", location: { href: "https://shop.example.test/products/example?utm_source=example&ad_id=ad_9&utm_id=u9", pathname: "/products/example" }, referrer: "", title: "Example" },
    archway: {
      v: 1, protocol: "archway.event.v1", core_event_id: "evt_pixel_0001", sequence: 3, consent: { scope: "analytics" }, click_ids: {},
      campaign: { source: "example", medium: "paid", campaign: "spring", term: "t1", content: "c1" },
      ad: { utm_id: "u9", ad_id: "ad_9", adset_id: "set_9", campaign_id: "cmp_9", placement: "feed" },
      touch: { id: "tch_pixel_0001", at: "2026-01-02T03:04:00.000Z", landing_path: "/products/example", referrer_origin: "https://ads.example.test" },
      client_id_source: "cookie", ...archway,
    },
    ...context,
  },
  data: {},
});
const parsePixel = (body: object) => {
  const parsed = parseEvent(body);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  return parsed.event;
};

test("the Pixel's context.archway.ad and touch reach the event, and the gate removes them below analytics", () => {
  const event = parsePixel(pixelBody());
  assert.deepEqual(event.context.campaign, { source: "example", medium: "paid", name: "spring", term: "t1", content: "c1", utm_id: "u9", ad_id: "ad_9", adset_id: "set_9", campaign_id: "cmp_9", placement: "feed" });
  assert.deepEqual(event.context.touch, { id: "tch_pixel_0001", at: "2026-01-02T03:04:00.000Z", landing_path: "/products/example", referrer_origin: "https://ads.example.test" });
  assert.equal("archway" in event.context, false);
  for (const scope of ["analytics", "marketing"] as ConsentScope[]) {
    const gated = applyConsentGate(event, scope);
    assert.equal(gated.context.campaign?.ad_id, "ad_9", scope);
    assert.equal(gated.context.touch?.id, "tch_pixel_0001", scope);
    assert.match(gated.context.page_url ?? "", /ad_id=ad_9/, scope);
  }
  for (const scope of ["denied", "unknown"] as ConsentScope[]) {
    const gated = applyConsentGate(event, scope);
    assert.deepEqual(gated.context.campaign, { source: "example", medium: "paid", name: "spring", term: "t1", content: "c1" }, scope);
    assert.equal("touch" in gated.context, false, scope);
    assert.equal(gated.context.page_url, "https://shop.example.test/products/example?utm_source=example", scope);
  }
});

test("archway.ad alone still gives a campaign; a top-level campaign or touch wins whole; bad values never reject", () => {
  const adOnly = parsePixel(pixelBody({ campaign: undefined }));
  assert.deepEqual(adOnly.context.campaign, { utm_id: "u9", ad_id: "ad_9", adset_id: "set_9", campaign_id: "cmp_9", placement: "feed" });
  const own = parsePixel(pixelBody({}, { campaign: { source: "own" }, touch: { id: "tch_own_0001", at: "2026-02-02T00:00:00Z" } }));
  assert.deepEqual(own.context.campaign, { source: "own" });
  assert.deepEqual(own.context.touch, { id: "tch_own_0001", at: "2026-02-02T00:00:00Z" });
  const bad = parsePixel(pixelBody({ ad: { ad_id: "{{ad.id}}", adset_id: 7, placement: "feed" }, touch: { id: "", at: "yesterday" } }));
  assert.equal(bad.context.campaign?.ad_id, undefined);
  assert.equal(bad.context.campaign?.adset_id, undefined);
  assert.equal(bad.context.campaign?.placement, "feed");
  assert.equal(bad.context.touch, undefined);
  assert.equal(parsePixel(pixelBody({ ad: "x", touch: [1] })).context.campaign?.source, "example");
});

test("a NUL or a lone surrogate in a new field drops that field and keeps the event", () => {
  const nul = "bad\u0000value";
  const lone = "/p\ud800x";
  const event = parse({ campaign: { ...campaign, placement: nul, utm_id: nul }, touch: { ...touch, landing_path: lone } });
  assert.equal(event.context.campaign?.placement, undefined);
  assert.equal(event.context.campaign?.utm_id, undefined);
  assert.equal(event.context.campaign?.ad_id, "ad_1");
  assert.equal(event.context.touch?.landing_path, undefined);
  assert.equal(event.context.touch?.id, touch.id);
  const viaPixel = parsePixel(pixelBody({ ad: { utm_id: nul, ad_id: "ad_9", placement: nul, adset_id: "set\u0000" }, touch: { ...touch, referrer_origin: "https://r.example.test\ud800" } }));
  assert.deepEqual(JSON.parse(JSON.stringify(viaPixel.context.campaign)), { source: "example", medium: "paid", name: "spring", term: "t1", content: "c1", ad_id: "ad_9" });
  assert.equal(viaPixel.context.touch?.referrer_origin, undefined);
  assert.equal(viaPixel.context.touch?.id, touch.id);
});

test("a null or bad touch field drops that field only; a bad id or at drops the touch", () => {
  const stored = (event: ReturnType<typeof parse>) => JSON.parse(JSON.stringify(event.context.touch));
  assert.deepEqual(stored(parse({ touch: { ...touch, referrer_origin: null } })), { id: touch.id, at: touch.at, landing_path: touch.landing_path });
  assert.deepEqual(stored(parse({ touch: { ...touch, landing_path: null } })), { id: touch.id, at: touch.at, referrer_origin: touch.referrer_origin });
  for (const [field, value] of [["landing_path", "/p?x=1"], ["landing_path", "/p#frag"], ["referrer_origin", "https://r.example.test/path"], ["referrer_origin", "not an origin"], ["referrer_origin", "ftp://r.example.test"], ["referrer_origin", 5]] as const) {
    const kept = parse({ touch: { ...touch, [field]: value } }).context.touch;
    assert.equal(kept?.id, touch.id, field);
    assert.equal(kept?.[field], undefined, `${field} ${String(value)}`);
  }
  for (const bad of [{ ...touch, id: "" }, { ...touch, id: "a b" }, { ...touch, at: "2026-02-30T00:00:00Z" }, { ...touch, at: "now" }]) assert.equal(parse({ touch: bad }).context.touch, undefined);
});

test("archway.touch is used only with an archway campaign or when there is no campaign", () => {
  const own = parsePixel(pixelBody({}, { campaign: { source: "own" } }));
  assert.deepEqual(own.context.campaign, { source: "own" });
  assert.equal(own.context.touch, undefined, "a touch of another ad must not join the sender's own campaign");
  const none = parsePixel(pixelBody({ campaign: undefined, ad: undefined }));
  assert.equal(none.context.campaign, undefined);
  assert.equal(none.context.touch?.id, "tch_pixel_0001");
  assert.equal(parsePixel(pixelBody()).context.touch?.id, "tch_pixel_0001");
});

test("the consent of a stored event ignores context.archway.consent, as it always did", () => {
  const withScope = (scope: string, context: object = {}) => pixelBody({ consent: { scope } }, context);
  const denied = withScope("denied");
  assert.equal(hasStatedConsent(denied), false, "a nested consent is not a stated consent of the event");
  assert.equal(parsePixel(denied).consent.scope, "unknown", "no default: the placeholder stays");
  const underDefault = parseEvent(denied, { consent: { scope: "marketing" } });
  assert.ok(underDefault.ok);
  assert.equal(underDefault.event.consent.scope, "marketing", "it does not lower a default");
  const underBatch = parseEvent(withScope("marketing"), { batchConsent: { scope: "denied" } });
  assert.ok(underBatch.ok);
  assert.equal(underBatch.event.consent.scope, "denied", "a batch that decided still decides");
  assert.equal(parsePixel({ ...withScope("analytics"), consent: { scope: "marketing" } }).consent.scope, "marketing", "the event's own consent wins");
  const gpc = parseEvent(pixelBody({ consent: { scope: "unknown", gpc: true } }), { batchConsent: { scope: "marketing" } });
  assert.ok(gpc.ok);
  assert.equal(gpc.event.consent.gpc, undefined, "a nested gpc changes nothing for the event");
  assert.equal(effectiveScope(gpc.event.consent), "marketing");
});

test("the Pixel's ad fields and touch are not read when its nested consent is decided below analytics", () => {
  const read = (scope: string) => parsePixel(pixelBody({ consent: { scope } })).context;
  for (const scope of ["analytics", "marketing"]) {
    assert.equal(read(scope).campaign?.ad_id, "ad_9", scope);
    assert.equal(read(scope).touch?.id, "tch_pixel_0001", scope);
  }
  const denied = read("denied");
  assert.deepEqual(denied.campaign, { source: "example", medium: "paid", name: "spring", term: "t1", content: "c1" });
  assert.equal(denied.touch, undefined);
  assert.equal(read("unknown").campaign?.ad_id, "ad_9", "an undecided nested consent states nothing");
});

test("a veto of one purpose in the Pixel's nested consent keeps its ad fields and touch out, also under a default that allows them", () => {
  const underDefault = (consent: object) => {
    const parsed = parseEvent(pixelBody({ consent }), { consent: { scope: "marketing" } });
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return parsed.event;
  };
  const veto = underDefault({ scope: "unknown", analytics_storage: "unknown", ad_storage: "denied" });
  assert.equal(veto.consent.scope, "marketing", "the consent of the stored event is the default, as before");
  assert.deepEqual(JSON.parse(JSON.stringify(veto.context.campaign)), { source: "example", medium: "paid", name: "spring", term: "t1", content: "c1" }, "no ad id");
  assert.equal(veto.context.touch, undefined, "no touch");
  const analyticsDenied = underDefault({ scope: "unknown", analytics_storage: "denied" });
  assert.equal(analyticsDenied.context.campaign?.ad_id, undefined);
  assert.equal(analyticsDenied.context.touch, undefined);
  for (const nested of [{ scope: "unknown" }, { consent_scope: "unknown", analytics_storage: "unknown", ad_storage: "unknown" }, { scope: "analytics" }, { scope: "marketing" }]) {
    const event = underDefault(nested);
    assert.equal(event.context.campaign?.ad_id, "ad_9", JSON.stringify(nested));
    assert.equal(event.context.touch?.id, "tch_pixel_0001", JSON.stringify(nested));
  }
});

// Sent by JavaScript code that calls the spec package (an HTTP route cannot send an inherited or a non-enumerable member). The branch read such a message as these two tests say, and main's copy of a consent must not change that.
const withoutAdIds = { source: "example", medium: "paid", name: "spring", term: "t1", content: "c1" };
const inheritedBlock = (inherited: object, own: object = {}) => Object.assign(Object.create(inherited) as object, own);
const hiddenMember = (name: string, value: unknown) => Object.defineProperty({}, name, { value, enumerable: false, writable: true, configurable: true });

test("the Pixel's nested consent states the scope that it states, also when the block inherits its scope or holds it as a member that is not enumerable", () => {
  const underDefault = (consent: object) => {
    const body = pixelBody({ consent });
    const parsed = parseEvent(body, { consent: { scope: "marketing" } });
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return { event: parsed.event, statement: consentStatement(body, parsed.event) };
  };
  const denying: Array<[string, object]> = [
    ["an inherited scope", inheritedBlock({ scope: "denied" })],
    ["an inherited consent_scope", inheritedBlock({ consent_scope: "denied" })],
    ["a scope that is not enumerable", hiddenMember("scope", "denied")],
    ["an own scope that is undefined beside an inherited consent_scope", inheritedBlock({ consent_scope: "denied" }, { scope: undefined })],
  ];
  for (const [name, consent] of denying) {
    const { event, statement } = underDefault(consent);
    assert.deepEqual(event.context.campaign, withoutAdIds, `${name}: no ad id`);
    assert.equal(event.context.touch, undefined, `${name}: no touch`);
    assert.deepEqual(statement, { stated: true, scope: "denied" }, `${name}: states denied`);
  }
  const allowing = underDefault(inheritedBlock({ scope: "marketing" }));
  assert.equal(allowing.event.context.campaign?.ad_id, "ad_9", "an inherited marketing scope allows the ad fields");
  assert.equal(allowing.event.context.touch?.id, "tch_pixel_0001");
  assert.deepEqual(allowing.statement, { stated: true, scope: "marketing" });
  assert.deepEqual(underDefault(inheritedBlock({ scope: "analytics" }, { gpc: true })).statement, { stated: true, scope: "analytics" }, "an inherited scope under an own Global Privacy Control");
});

test("consentStatement states the scope of the event's own consent and of the Segment place when the block inherits its scope or holds it as a member that is not enumerable, while the stored consent stays as main has it", () => {
  const base = { event_id: "evt_sibling_1", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z" };
  const cases: Array<[string, object]> = [
    ["an own consent that inherits scope denied", { ...base, consent: inheritedBlock({ scope: "denied" }) }],
    ["an own consent whose scope denied is not enumerable", { ...base, consent: hiddenMember("scope", "denied") }],
    ["an own consent that inherits consent_scope denied", { ...base, consent: inheritedBlock({ consent_scope: "denied" }) }],
    ["an own marketing consent beside a Segment place that inherits scope denied", { ...base, consent: { scope: "marketing" }, context: { consent: inheritedBlock({ scope: "denied" }) } }],
    ["only a Segment place that inherits scope denied", { ...base, context: { consent: inheritedBlock({ scope: "denied" }) } }],
    ["only a Segment place whose scope denied is not enumerable", { ...base, context: { consent: hiddenMember("scope", "denied") } }],
  ];
  for (const [name, raw] of cases) {
    const parsed = parseEvent(raw, { consent: { scope: "analytics" } });
    assert.ok(parsed.ok, `${name}: ${JSON.stringify(parsed)}`);
    assert.deepEqual(consentStatement(raw, parsed.event), { stated: true, scope: "denied" }, `${name}: states denied`);
    // The consent of the stored event is what main stores for these blocks (checked against f20fbc4): main's copy of the block holds no scope, and the schema fills `unknown`.
    assert.equal(parsed.event.consent.scope, "unknown", `${name}: the stored consent is main's`);
  }
});

test("the Pixel's ad fields and touch are read only from an archway that the context holds as an own member that is enumerable, and the rest of an inherited archway is read as main reads it", () => {
  const archway = pixelBody().context.archway;
  const document = pixelBody().context.document;
  for (const [name, context] of [
    ["an inherited archway", inheritedBlock({ archway }, { document })],
    ["an archway that is not enumerable", Object.defineProperty({ document }, "archway", { value: archway, enumerable: false })],
  ] as const) {
    const body = { ...pixelBody(), context };
    const parsed = parseEvent(body, { consent: { scope: "marketing" } });
    assert.ok(parsed.ok, JSON.stringify(parsed));
    assert.deepEqual(parsed.event.context.campaign, withoutAdIds,`${name}: the campaign of the archway is read as on main, its ad fields are not`);
    assert.equal(parsed.event.context.touch, undefined, `${name}: no touch`);
  }
  // The consent that such an archway nests states what it stated before main's copy of a consent: the gate is not skipped by an archway that the normalizer does not read.
  const denied = { ...pixelBody({ consent: { scope: "denied" } }), context: inheritedBlock({ archway: { ...archway, consent: { scope: "denied" } } }, { document }) };
  const parsed = parseEvent(denied, { consent: { scope: "marketing" } });
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(consentStatement(denied, parsed.event), { stated: true, scope: "denied" });
});

test("withoutAdFields keeps a campaign that the sender sent empty and removes one that its removal emptied", () => {
  const empty = withoutAdFields(parse({ campaign: {} }));
  assert.deepEqual(empty.context.campaign, {});
  const only = withoutAdFields(parse({ campaign: { ad_id: "ad_1", placement: "feed" } }));
  assert.equal("campaign" in only.context, false);
  assert.deepEqual(applyConsentGate(parse({ campaign: {} }), "denied").context.campaign, {});
});

test("consentStatement reads what a message states for attribution: the strictest of its own, nested and batch consent, capped by Global Privacy Control", () => {
  const read = (raw: object, defaults: Parameters<typeof parseEvent>[1] = {}) => {
    const parsed = parseEvent(raw, defaults);
    assert.ok(parsed.ok);
    return consentStatement(raw, parsed.event, defaults.batchConsent);
  };
  assert.deepEqual(read(pixelBody({ consent: { scope: "denied" } })), { stated: true, scope: "denied" }, "a decided nested consent");
  assert.deepEqual(read(pixelBody({ consent: { scope: "unknown" } }), { consent: { scope: "marketing" } }), { stated: false, scope: "marketing" }, "a default and an undecided consent state nothing");
  assert.deepEqual(read(pixelBody({ consent: { scope: "unknown", gpc: true } }), { consent: { scope: "marketing" } }), { stated: false, scope: "analytics" }, "Global Privacy Control caps even when no scope is stated");
  assert.deepEqual(read(pixelBody({ consent: { scope: "marketing" } }), { batchConsent: { scope: "denied" } }), { stated: true, scope: "denied" }, "a nested marketing consent never lifts a denied batch");
  const own = { event_id: "evt_owncons1", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "v_own" }, consent: { scope: "marketing" } };
  assert.deepEqual(read(own, { batchConsent: { scope: "denied" } }), { stated: true, scope: "denied" }, "nor does the event's own consent, though the stored event keeps it");
  assert.deepEqual(read(own, { batchConsent: { scope: "unknown" } }), { stated: true, scope: "marketing" }, "a batch that decided nothing lowers nothing");
  assert.deepEqual(read(pixelBody({ consent: { scope: "analytics" } }), { batchConsent: { scope: "unknown", gpc: true } }), { stated: true, scope: "analytics" }, "a batch that decided nothing states nothing, so the nested analytics (capped by the batch's Global Privacy Control) decides");
  assert.deepEqual(read(own, { batchConsent: { scope: "marketing", gpc: true } }), { stated: true, scope: "analytics" }, "a batch's Global Privacy Control");
  assert.deepEqual(read(pixelBody({ consent: { scope: "marketing", gpc: true } }), { batchConsent: { scope: "marketing" } }), { stated: true, scope: "analytics" }, "a nested Global Privacy Control");
  assert.deepEqual(read({ ...own, consent: { scope: "unknown" } }), { stated: false, scope: "marketing" }, "an own consent that decided nothing states nothing");
});

test("consentStatement reads an explicit veto in a nested or batch consent as a decision, and an undecided placeholder as none", () => {
  const read = (raw: object, defaults: Parameters<typeof parseEvent>[1] = {}) => {
    const parsed = parseEvent(raw, defaults);
    assert.ok(parsed.ok);
    return consentStatement(raw, parsed.event, defaults.batchConsent);
  };
  const veto = { scope: "unknown", analytics_storage: "unknown", ad_storage: "denied" };
  const own = { event_id: "evt_owncons2", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "v_own" } };
  assert.deepEqual(read(pixelBody({ consent: veto })), { stated: true, scope: "unknown" }, "a nested veto of advertising states unknown, which refuses");
  assert.deepEqual(read(pixelBody({ consent: veto }), { consent: { scope: "marketing" } }), { stated: true, scope: "unknown" }, "also under a default that allows everything");
  assert.deepEqual(read(pixelBody({ consent: { scope: "unknown", ad_storage: "unknown", analytics_storage: "unknown" } }), { consent: { scope: "marketing" } }), { stated: false, scope: "marketing" }, "a placeholder in which every purpose is unknown states nothing");
  assert.deepEqual(read(pixelBody({ consent: { scope: "unknown", sale_of_data: "denied" } }), { consent: { scope: "marketing" } }), { stated: true, scope: "unknown" }, "a veto of the sale of data is a decision too");
  assert.deepEqual(read(own, { batchConsent: veto as never }), { stated: true, scope: "unknown" }, "a batch consent that vetoes a purpose states unknown");
  assert.deepEqual(read({ ...own, consent: { scope: "marketing" } }, { batchConsent: veto as never }), { stated: true, scope: "unknown" }, "and lowers an event whose own consent is marketing");
  assert.deepEqual(read({ ...own, consent: { scope: "marketing" } }, { batchConsent: { scope: "unknown" } }), { stated: true, scope: "marketing" }, "a batch placeholder lowers nothing");
});

test("consentStatement: a batch consent that decided nothing states nothing, also for an event that has no consent of its own", () => {
  const parse = (raw: object, batchConsent: Parameters<typeof parseEvent>[1] extends infer D ? (D extends { batchConsent?: infer B } ? B : never) : never) => {
    const parsed = parseEvent(raw, { batchConsent });
    assert.ok(parsed.ok);
    return { raw, event: parsed.event, batchConsent };
  };
  const bare = { event_id: "evt_nobatch1", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "v_bare" } };
  for (const placeholder of [{ scope: "unknown" }, { scope: "unknown", analytics_storage: "unknown", ad_storage: "unknown" }] as const) {
    const { raw, event, batchConsent } = parse(bare, placeholder);
    assert.deepEqual(consentStatement(raw, event, batchConsent), { stated: false, scope: "marketing" }, `an unstated event under the placeholder ${JSON.stringify(placeholder)}`);
  }
  const gpc = parse(bare, { scope: "unknown", gpc: true });
  assert.deepEqual(consentStatement(gpc.raw, gpc.event, gpc.batchConsent), { stated: false, scope: "analytics" }, "Global Privacy Control still caps it");
  const denied = parse(bare, { scope: "denied" });
  assert.deepEqual(consentStatement(denied.raw, denied.event, denied.batchConsent), { stated: true, scope: "denied" }, "a batch that decided states it");
  const own = parse({ ...bare, consent: { scope: "marketing" } }, { scope: "unknown" });
  assert.deepEqual(consentStatement(own.raw, own.event, own.batchConsent), { stated: true, scope: "marketing" }, "an event's own consent is its own statement");
});

test("consentStatement: an event's own undecided placeholder states nothing, wherever the placeholder sits", () => {
  const own = { event_id: "evt_ownplace1", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "v_place" } };
  const placeholder = { scope: "unknown" } as const;
  const read = (raw: object, batchConsent?: Parameters<typeof parseEvent>[1] extends infer D ? (D extends { batchConsent?: infer B } ? B : never) : never) => {
    const parsed = parseEvent(raw, batchConsent ? { batchConsent } : {});
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return consentStatement(raw, parsed.event, batchConsent);
  };
  assert.deepEqual(read({ ...own, consent: placeholder }), { stated: false, scope: "marketing" }, "sent alone, it states nothing");
  assert.deepEqual(read({ ...own, consent: { scope: "unknown", analytics_storage: "unknown", ad_storage: "unknown" } }), { stated: false, scope: "marketing" }, "a placeholder in which every purpose is unknown");
  assert.deepEqual(read({ ...own, consent: placeholder }, { scope: "unknown" }), { stated: false, scope: "marketing" }, "beside a batch that decided nothing");
  assert.deepEqual(read({ ...own, consent: placeholder }, { scope: "marketing" }), { stated: true, scope: "marketing" }, "in a batch that decided, it states the batch's consent, as the stored event does");
  assert.deepEqual(read({ ...own, consent: placeholder }, { scope: "denied" }), { stated: true, scope: "denied" }, "also when the batch denies");
  assert.deepEqual(read({ ...own, consent: { scope: "unknown", gpc: true } }), { stated: false, scope: "analytics" }, "Global Privacy Control on a placeholder still lowers the statement to analytics");
  assert.deepEqual(read({ ...own, consent: { scope: "unknown", ad_storage: "denied" } }), { stated: true, scope: "denied" }, "an explicit veto of one purpose under an undecided scope is a decision, as it was");
  assert.deepEqual(read({ ...own, consent: placeholder, context: { archway: { consent: { scope: "denied" } } } }), { stated: true, scope: "denied" }, "a placeholder beside a decided nested consent states the nested one");
  assert.deepEqual(read({ ...own, consent: placeholder, context: { archway: { consent: { scope: "marketing" } } } }), { stated: true, scope: "marketing" }, "also when the nested one allows");
  assert.deepEqual(read({ ...own, consent: { a: 1 } }), { stated: true, scope: "unknown" }, "a block with members that no consent has is stripped to a placeholder by the parse, and it is a consent that cannot be read: it states unknown");
  assert.deepEqual(read({ ...own, consent: { scope: "unknown", note: "x" } }), { stated: true, scope: "unknown" }, "a placeholder with a member of its own that no consent has is not the placeholder that a Pixel sends");
});

test("isUnreadableConsent: one test for the own, the nested and the batch consent that a sender wrote", () => {
  // A block that the normalizer reads as a placeholder although it is none: an object with no member that a consent has, or with members that no consent has, or with a Segment shape that names no category that a consent has.
  for (const sent of [{ a: 1 }, { note: "x" }, { scope: "unknown", note: "x" }, { consent_scope: "unknown", note: "x" }, { categoryPreferences: { Foo: true } }, { categoryPreferences: {}, a: 1 }]) assert.equal(isUnreadableConsent(sent), true, JSON.stringify(sent));
  // What states nothing, or states something, or cannot be examined here: the empty block, the placeholders in both spellings, a placeholder with a flag, decided blocks, and a value that is no object.
  for (const sent of [{}, { scope: "unknown" }, { consent_scope: "unknown" }, { gpc: true }, { scope: "unknown", analytics_storage: "unknown", ad_storage: "unknown" }, { scope: "denied" }, { scope: "unknown", ad_storage: "denied" }, { categoryPreferences: { Analytics: false } }, undefined, null, 7, "denied", [], [{ a: 1 }]])
    assert.equal(isUnreadableConsent(sent), false, JSON.stringify(sent) ?? "undefined");
  // The own consent is read by it: `{ a: 1 }` states unknown (it refuses), `{}` and the placeholders state nothing.
  const own = { event_id: "evt_unreadable1", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "v_unread" } };
  const read = (consent: object) => {
    const parsed = parseEvent({ ...own, consent });
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return consentStatement({ ...own, consent }, parsed.event);
  };
  assert.deepEqual(read({ a: 1 }), { stated: true, scope: "unknown" });
  assert.deepEqual(read({}), { stated: false, scope: "marketing" });
  assert.deepEqual(read({ scope: "unknown" }), { stated: false, scope: "marketing" });
});

test("consentStatement: every own consent that a decided batch replaces states nothing when its event is sent alone, also in the Pixel's spelling `consent_scope`", () => {
  const own = { event_id: "evt_ownplace2", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "v_place" } };
  const read = (raw: object, batchConsent?: { scope: ConsentScope }) => {
    const parsed = parseEvent(raw, batchConsent ? { batchConsent } : {});
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return { stored: parsed.event.consent.scope, ...consentStatement(raw, parsed.event, batchConsent) };
  };
  const placeholders = [
    { scope: "unknown" }, { consent_scope: "unknown" }, { scope: "unknown", consent_scope: "unknown" }, { consent_scope: "unknown", analytics_storage: "unknown", ad_storage: "unknown", ad_user_data: "unknown", ad_personalization: "unknown" },
    { consent_scope: "unknown", gpc: false }, { consent_scope: "unknown", source: "cmp" }, { consent_scope: "unknown", region: "US-CA" }, { consent_scope: "unknown", policy_revision: "r1" },
  ];
  for (const consent of placeholders) {
    const name = JSON.stringify(consent);
    assert.deepEqual(read({ ...own, consent }, { scope: "denied" }), { stored: "denied", stated: true, scope: "denied" }, `${name} in a batch that denies: the batch's consent replaces it`);
    assert.deepEqual(read({ ...own, consent }, { scope: "marketing" }), { stored: "marketing", stated: true, scope: "marketing" }, `${name} in a batch that allows: the batch's consent replaces it`);
    assert.deepEqual(read({ ...own, consent }), { stored: "unknown", stated: false, scope: "marketing" }, `${name} sent alone states nothing`);
    assert.deepEqual(read({ ...own, consent }, { scope: "unknown" }), { stored: "unknown", stated: false, scope: "marketing" }, `${name} beside a batch that decided nothing states nothing`);
  }
  assert.deepEqual(read({ ...own, consent: { consent_scope: "unknown", gpc: true } }), { stored: "unknown", stated: false, scope: "analytics" }, "Global Privacy Control on such a placeholder still lowers the statement to analytics");
  assert.deepEqual(read({ ...own, consent: { consent_scope: "unknown", ad_storage: "denied" } }), { stored: "unknown", stated: true, scope: "denied" }, "a veto of one purpose is a decision in this spelling too");
  for (const consent of [{ consent_scope: "unknown", note: "x" }, { a: 1 }]) {
    const name = JSON.stringify(consent);
    assert.deepEqual(read({ ...own, consent }, { scope: "marketing" }), { stored: "unknown", stated: true, scope: "unknown" }, `${name} is not replaced by the batch's consent, and it refuses`);
    assert.deepEqual(read({ ...own, consent }), { stored: "unknown", stated: true, scope: "unknown" }, `${name} sent alone refuses too`);
  }
});

test("consentStatement reads the Segment place of a consent (`context.consent`) as a source of its own, whatever the event's own consent is", () => {
  const own = { event_id: "evt_segplace1", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "v_seg" } };
  const segment = { categoryPreferences: { Analytics: true, Advertising: false } };
  const read = (raw: object, batchConsent?: { scope: ConsentScope }) => {
    const parsed = parseEvent(raw, batchConsent ? { batchConsent } : {});
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return consentStatement(raw, parsed.event, batchConsent);
  };
  const placeholder = { ...own, consent: { scope: "unknown" }, context: { consent: segment } };
  assert.deepEqual(read(placeholder), { stated: true, scope: "analytics" }, "a placeholder of its own beside a decided Segment block: the Segment block states analytics when the event is sent alone");
  assert.deepEqual(read(placeholder, { scope: "marketing" }), { stated: true, scope: "analytics" }, "and the same inside a batch that allows");
  assert.deepEqual(read(placeholder, { scope: "unknown" }), { stated: true, scope: "analytics" }, "and inside a batch that decided nothing");
  assert.deepEqual(read(placeholder, { scope: "denied" }), { stated: true, scope: "denied" }, "a batch that denies is stricter");
  assert.deepEqual(read({ ...own, context: { consent: segment } }), { stated: true, scope: "analytics" }, "the Segment place alone, with no consent of the event, is unchanged");
  assert.deepEqual(read({ ...own, consent: { scope: "marketing" }, context: { consent: segment } }), { stated: true, scope: "analytics" }, "beside an own consent that allows, the Segment block is stricter");
  assert.deepEqual(read({ ...own, consent: { scope: "unknown" }, context: { consent: { categoryPreferences: {} } } }), { stated: false, scope: "marketing" }, "a Segment block that decided nothing states nothing");
  assert.deepEqual(read({ ...own, consent: { scope: "unknown" }, context: { consent: { categoryPreferences: { Analytics: true, Advertising: true }, gpc: true } } }), { stated: true, scope: "analytics" }, "Global Privacy Control of the Segment block lowers the statement to analytics");
  assert.deepEqual(read({ ...own, consent: { scope: "unknown" }, context: { consent: { scope: "unknown", gpc: true } } }), { stated: false, scope: "analytics" }, "also on a Segment block that decided nothing");
});

test("what a consent block states: one table for the own, the nested and the batch consent", () => {
  const base = { event_id: "evt_table0001", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "v_table" } };
  const statementIn = (place: "own" | "nested" | "batch", block: object, segment: boolean) => {
    const ctx = segment ? { consent: {} } : undefined;
    const raw = place === "own" ? { ...base, consent: block, ...(ctx ? { context: ctx } : {}) }
      : place === "nested" ? { ...base, context: { archway: { consent: block }, ...(ctx ?? {}) } }
      : { ...base, ...(ctx ? { context: ctx } : {}) };
    const batch = place === "batch" ? consentFromCategories(block) : undefined;
    const parsed = parseEvent(raw, batch ? { batchConsent: batch } : {});
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return consentStatement(raw, parsed.event, batch);
  };
  const none = { stated: false, scope: "marketing" };
  // A block that is read, and what it states in every place. `segment` puts an empty Segment block beside it.
  const READ: { name: string; block: object; segment?: boolean; states: { stated: boolean; scope: ConsentScope } }[] = [
    { name: "denied", block: { scope: "denied" }, states: { stated: true, scope: "denied" } },
    { name: "analytics", block: { scope: "analytics" }, states: { stated: true, scope: "analytics" } },
    { name: "analytics beside an empty Segment block", block: { scope: "analytics" }, segment: true, states: { stated: true, scope: "analytics" } },
    { name: "a placeholder", block: { scope: "unknown" }, states: none as { stated: boolean; scope: ConsentScope } },
    { name: "the placeholder of the Pixel", block: { consent_scope: "unknown", analytics_storage: "unknown", ad_storage: "unknown" }, states: none as { stated: boolean; scope: ConsentScope } },
    { name: "the empty block", block: {}, states: none as { stated: boolean; scope: ConsentScope } },
    { name: "unknown with one purpose denied", block: { scope: "unknown", ad_storage: "denied" }, states: { stated: true, scope: "denied" } },
    { name: "unknown with the sale of data denied", block: { scope: "unknown", sale_of_data: "denied" }, states: { stated: true, scope: "unknown" } },
    { name: "unknown with the sale of data denied, as false", block: { scope: "unknown", sale_of_data: false }, states: { stated: true, scope: "unknown" } },
    { name: "marketing with a member that no consent has", block: { scope: "marketing", a: 1 }, states: { stated: true, scope: "marketing" } },
  ];
  for (const row of READ) for (const place of ["own", "nested", "batch"] as const) {
    assert.deepEqual(statementIn(place, row.block, row.segment === true), row.states, `${row.name} in the ${place} place`);
    assert.equal(isUnreadableConsent(row.block), false, `${row.name} is read`);
  }
  // A block that cannot be read: the caller refuses what the message names, from the time of receipt. In the own place it also states `unknown`.
  for (const block of [{ a: 1 }, { note: "x" }, { scope: "unknown", note: "x" }, { scope: "unknown", note: "x", sale_of_data: "denied" }, { categoryPreferences: { Foo: true }, sale_of_data: "denied" }, { scope: "unknown", source: 5 }])
    assert.equal(isUnreadableConsent(block), true, JSON.stringify(block));
  assert.deepEqual(statementIn("own", { a: 1 }, false), { stated: true, scope: "unknown" });
  assert.deepEqual(statementIn("own", { scope: "unknown", note: "x" }, false), { stated: true, scope: "unknown" });
});

test("toCanonicalInput never throws for a nested consent that cannot be examined, and then reads no ad field and no touch of the Pixel", () => {
  const deep = (levels: number): unknown => { let v: unknown = 0; for (let i = 0; i < levels; i++) v = [v]; return v; };
  const raw = { event_id: "evt_deepnest1", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", context: { archway: { consent: { scope: "unknown", source: deep(9_000) }, ad: { ad_id: "ad_1" }, touch: { id: "tch_0123456789abcdef", at: "2026-01-02T03:04:05Z" } } } };
  const out = toCanonicalInput(raw, { consent: { scope: "marketing" } });
  const context = out.context as Record<string, unknown>;
  assert.equal(context.campaign, undefined);
  assert.equal(context.touch, undefined);
  // The same block with a value that can be examined keeps the Pixel's fields (an undecided placeholder allows them).
  const shallow = toCanonicalInput({ ...raw, context: { archway: { consent: { scope: "unknown", source: "cmp" }, ad: { ad_id: "ad_1" } } } }, { consent: { scope: "marketing" } });
  assert.deepEqual((shallow.context as Record<string, unknown>).campaign, { ad_id: "ad_1" });
});
