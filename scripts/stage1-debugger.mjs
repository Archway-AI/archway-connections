import assert from "node:assert/strict";

export async function verifyDebugger(t, page, fixture, source, eventId, screenshot) {
  const { appOrigin, db, vendor } = fixture;
  const writes = vendor.requests.length;
  const inspect = (id) => page.getByRole("button", { name: "Inspect " + id, exact: true });
  const exact = (text) => page.getByText(text, { exact: true }).first();
  const button = (name) => page.getByRole("button", { name, exact: true }).first();
  const admin = async (path) => {
    const res = await db.call("GET", "/admin/v1/workspaces/" + path, { admin: true });
    assert.equal(res.status, 200);
    return res.json;
  };
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(appOrigin + "/debugger?source=" + source.id + "&event=product_added");
  await inspect(eventId).waitFor();
  await page.reload();
  await page.getByLabel("Search loaded events").fill(eventId);
  await inspect(eventId).click();
  await exact(eventId).waitFor();
  await exact("archway.event.v1").waitFor();
  await exact("Consent stated in record").locator("..").getByText("Yes", { exact: true }).waitFor();
  await exact("2 attempts").waitFor();
  await exact("test-marketing-v3").waitFor();
  await exact("storefront-fixture-7").waitFor();
  await screenshot(page, "11-debugger-policy");
  const row = (await admin("studio/events?source_id=" + source.id)).find((r) => r.event_id === eventId);
  assert.equal(row.consent_stated, true);
  const log = page.waitForResponse((res) => {
    const url = new URL(res.url());
    return url.pathname === "/api/studio/log" && url.searchParams.get("event_row_id") === row.id;
  });
  await button("Load attempt log").click();
  const { entries } = await (await log).json();
  assert.deepEqual(entries.map((e) => e.responseStatus).sort(), [202, 503]);
  await exact("503").waitFor();
  await exact("202").waitFor();
  await exact("Accepted means the destination accepted the request. Confirm the stored result in the destination.").waitFor();
  assert.equal(await page.getByText("Confirmed", { exact: true }).count(), 0);
  await screenshot(page, "11-debugger-retry");
  assert.equal(new URL(fixture.apiBaseUrl).hostname, "127.0.0.1");
  assert.ok(fixture.otherKey);
  const readAsOther = (path) => fetch(fixture.apiBaseUrl + "/admin/v1/workspaces/" + path, {
    headers: { authorization: "Bearer " + fixture.otherKey }, redirect: "error",
  });
  const hidden = await readAsOther("unrelated/events?source_id=" + source.id);
  assert.equal(hidden.status, 200);
  assert.deepEqual(await hidden.json(), []);
  const logOutside = await readAsOther("unrelated/log?event_row_id=" + row.id);
  assert.equal(logOutside.status, 200);
  const empty = await logOutside.json();
  assert.deepEqual(empty.entries, []);
  assert.deepEqual(empty.deliveries, []);
  for (const query of ["events?source_id=" + source.id, "log?event_row_id=" + row.id]) {
    const denied = await readAsOther("studio/" + query);
    assert.ok([403, 404].includes(denied.status), "Other operator cannot read the original workspace");
  }
  t.diagnostic("Reloaded the exact Pixel event with policy test-marketing-v3, build storefront-fixture-7, protocol archway.event.v1, two attempts and 503/202. Second workspace saw no events or attempts.");

  const feed = await db.call("POST", "/admin/v1/workspaces/studio/sources", {
    admin: true, body: { name: "Burst", kind: "http", environment: "test" },
  });
  assert.equal(feed.status, 201);
  const send = async (start, size) => {
    const batch = Array.from({ length: size }, (_, i) => ({
      type: "track", messageId: "burst_id_" + (start + i), event: "Debug Burst",
      anonymousId: "burst_id_test", integrations: { All: false }, consent: { scope: "denied" },
    }));
    const res = await db.call("POST", "/v1/batch", { key: feed.json.write_key, body: { batch } });
    assert.equal(res.status, 202, res.json.error);
    assert.equal(res.json.rejected, 0);
  };
  await send(0, 1);
  const path = "/debugger?source=" + feed.json.id + "&event=debug_burst";
  await page.goto(appOrigin + path);
  await inspect("burst_id_0").waitFor();
  await exact("Live · SSE").waitFor();
  // Leave one snapshot unfinished and switch back before the old request resolves.
  const name = page.getByPlaceholder(/Exact event name/);
  const pending = Promise.withResolvers();
  await page.route("**/api/studio/events?*event_name=slow_filter*", async (route) => {
    await pending.promise;
    await route.abort().catch(() => {});
  }, { times: 1 });
  const waiting = page.waitForRequest((req) => req.url().includes("/events?") && req.url().includes("slow_filter"));
  await name.fill("slow_filter");
  await waiting;
  const resumed = page.waitForRequest((req) => req.url().includes("/events/stream?") && req.url().includes("debug_burst"));
  await name.fill("debug_burst");
  try {
    await resumed;
    await exact("Live · SSE").waitFor();
  } finally {
    pending.resolve();
  }
  await button("Pause").click();
  // Model an insert that started before the snapshot and committed just behind its cursor.
  await send(211, 1);
  const late = await db.pool.query(`UPDATE events AS newer SET received_at = original.received_at - interval '1 second'
    FROM events AS original WHERE newer.source_id = $1 AND newer.event_id = 'burst_id_211'
    AND original.source_id = newer.source_id AND original.event_id = 'burst_id_0'`, [feed.json.id]);
  assert.equal(late.rowCount, 1);
  await button("Live").click();
  await inspect("burst_id_211").waitFor();
  await exact("Live · SSE").waitFor();
  t.diagnostic("Returning to the original filter while its replacement was pending restored SSE. A late row behind the previous cursor appeared after resume.");
  await button("Pause").click();
  await send(1, 70);
  assert.equal(await inspect("burst_id_1").count(), 0);
  // Fail only the first reconnect. Both the original stream and recovery hit Studio.
  let interruptedCursor;
  await page.route("**/api/studio/events/stream?*", async (route) => {
    interruptedCursor = route.request().headers()["last-event-id"];
    await route.fulfill({ status: 503, body: "" });
  }, { times: 1 });
  await button("Live").click();
  await page.getByText(/Stream interrupted/).waitFor();
  assert.ok(interruptedCursor);
  const reconnect = page.waitForRequest((req) => new URL(req.url()).pathname === "/api/studio/events/stream");
  await send(71, 70);
  await send(141, 70);
  assert.equal((await reconnect).headers()["last-event-id"], interruptedCursor);
  await exact("Live · SSE").waitFor();
  await exact("200 loaded").waitFor();
  await inspect("burst_id_210").waitFor();
  const expected = await admin("studio/events?source_id=" + feed.json.id + "&limit=200");
  assert.equal(expected.length, 200);
  const labels = await page.locator('button[aria-label^="Inspect burst_id_"]').evaluateAll((buttons) => buttons.map((b) => b.getAttribute("aria-label")));
  assert.deepEqual(labels, expected.map((ev) => "Inspect " + ev.event_id));
  await button("Refresh").click();
  await page.getByText(/Showing the latest 200/).waitFor();
  await page.getByLabel("Search loaded events").fill("burst_id_210");
  await inspect("burst_id_210").click();
  await exact("All off").waitFor();
  await exact("No recorded violations").waitFor();
  assert.equal(await page.getByText("Allowed", { exact: true }).count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot(page, "12-debugger-burst-mobile");
  assert.equal(vendor.requests.length, writes);
  t.diagnostic("Paused, interrupted the first reconnect, then restored SSE across a 210-event burst. All 200 visible IDs matched the server in order. Gap and limit notices were distinct. No provider writes.");
}
