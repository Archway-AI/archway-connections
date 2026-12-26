import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { DeviceWebClient } from "./index.ts";
import type { DeviceEvent, DevicePlugin, DeviceSend, DeviceWebOptions, WireEvent } from "./index.ts";

const clients: DeviceWebClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.destroy();
});

function setup(load: DevicePlugin["load"], options: Partial<DeviceWebOptions> = {}) {
  const requests: WireEvent[] = [];
  const navigator = { globalPrivacyControl: false };
  const c = new DeviceWebClient({
    window: { location: new URL("https://shop.example/?gclid=private"), navigator },
    writeKey: "browser",
    endpoint: "/collect",
    fetch: async (_, init) => {
      requests.push(...JSON.parse(String(init?.body)).batch);
      return new Response(null, { status: 202 });
    },
    devicePlugins: [{ name: "device", enabled: true, events: ["purchase"], properties: ["value_minor", "items"], load }],
    ...options,
  });
  clients.push(c);
  return { c, navigator, requests };
}

test("device actions only see new, allowlisted marketing events with the cloud ID", async () => {
  const events: DeviceEvent[] = [];
  let loads = 0;
  const { c, requests } = setup(() => {
    loads++;
    return ev => { events.push(ev); };
  });
  c.track("purchase");
  c.setConsent("marketing");
  c.page();
  c.identify("a", { email: "a@example.test" });
  c.track("ignored");
  await c.flush();
  assert.equal(loads, 0);
  c.order({ orderId: "123", currency: "USD", valueMinor: 125, items: [{ item_id: "private" }] });
  c.order({ orderId: "456", currency: "USD", valueMinor: 500 });
  await c.flush();
  await setImmediate();
  assert.equal(loads, 1);
  assert.deepEqual(events.map(e => e.event_id), ["purchase_123", "purchase_456"]);
  assert.deepEqual(JSON.parse(JSON.stringify(events[0])), {
    event_id: requests[4]!.event_id, event_name: "purchase", occurred_at: requests[4]!.occurred_at, properties: { value_minor: 125 },
  });
});

test("unknown, conflicting purposes, analytics and GPC do not enable marketing devices, even with cloud consent disabled", async () => {
  let loads = 0;
  const { c, navigator } = setup(() => { loads++; return () => {}; }, { requireConsent: false });
  c.track("purchase");
  c.setConsent("analytics");
  c.track("purchase");
  navigator.globalPrivacyControl = true;
  c.setConsent("marketing");
  c.track("purchase");
  const conflict = setup(() => { loads++; return () => {}; }, {
    consent: { name: "cmp", start: (_win, emit) => {
      emit({ source: "cmp", scope: "marketing", ad_user_data: "denied" });
      return () => {};
    } },
  });
  conflict.c.track("purchase");
  await setImmediate();
  assert.equal(loads, 0);
});

test("logout, identity switch, withdrawal, purpose downgrade or destroy cancels a lazy load despite later grants", async () => {
  for (const stop of ["reset", "switch", "denied", "analytics", "unknown", "destroy"]) {
    const deferred = Promise.withResolvers<DeviceSend>();
    let sends = 0;
    const signals: AbortSignal[] = [];
    const { c } = setup(signal => { signals.push(signal); return deferred.promise; });
    c.setConsent("marketing");
    c.identify("before");
    c.track("purchase");
    await setImmediate();
    if (stop === "reset") c.reset();
    else if (stop === "switch") c.identify("after");
    else if (stop === "destroy") c.destroy();
    else if (stop === "analytics" || stop === "unknown" || stop === "denied") c.setConsent(stop);
    c.setConsent("marketing");
    deferred.resolve(() => { sends++; });
    await setImmediate();
    assert.equal(signals[0]?.aborted, true, stop);
    assert.equal(sends, 0, stop);
  }
});

test("a failed device can reload on new capture without blocking the collector or replaying lost events", async () => {
  let loads = 0;
  const errors: string[] = [];
  const { c, requests } = setup(() => {
    if (++loads === 1) throw new Error("sensitive");
    return async () => { throw new Error("sensitive"); };
  }, { onDeviceError: (_, stage) => { errors.push(stage); } });
  c.setConsent("marketing");
  c.track("purchase");
  await setImmediate();
  c.track("purchase");
  await c.flush();
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.deepEqual(errors, ["load", "send"]);
});

test("a slow plugin has a bounded backlog and cannot delay or discard cloud events", async () => {
  const deferred = Promise.withResolvers<DeviceSend>();
  const errors: string[] = [];
  const { c, requests } = setup(() => deferred.promise, {
    maxBatchSize: 100,
    onDeviceError: (_, stage) => { errors.push(stage); },
  });
  c.setConsent("marketing");
  for (let i = 0; i < 101; i++) c.track("purchase");
  await c.flush();
  assert.equal(requests.length, 101);
  assert.deepEqual(errors, ["overflow"]);
  let sent = 0;
  deferred.resolve(() => { sent++; });
  await setImmediate();
  assert.equal(sent, 100);
});

test("denial clears the shopper identity and ignores identifies while denied", async () => {
  const { c, requests } = setup(() => () => {});
  c.setConsent("marketing");
  const old = c.getAnonymousId();
  c.identify("old", { email: "old@example.test" });
  c.setConsent("denied");
  c.identify("denied", { phone: "5555555555" });
  c.setConsent("marketing");
  c.track("fresh");
  c.identify("denied", { first_name: "New" });
  await c.flush();
  assert.notEqual(old, c.getAnonymousId());
  assert.equal(requests[0]?.identity.user_id, undefined);
  assert.deepEqual(requests[1]?.traits, { first_name: "New" });
});
