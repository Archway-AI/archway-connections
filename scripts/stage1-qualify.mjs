// Separate operator command. The browser never receives credentials or sends provider traffic.
import { readFile, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { klaviyoAdapter } from "@archwayai/connections-destinations";
import { verifyReadback, verifyTarget } from "./stage1-readback.mjs";

// [profiles, events, confirmed absent] for each independent GET in the browser run.
const expected = [
  [0, 0, 2], [1, 0, 1], [1, 1, 1], [1, 1, 1], [1, 2, 1], [1, 2, 1], [1, 2, 1],
  [0, 0, 100], [2, 0, 2], [2, 0, 2], [2, 0, 2], [2, 0, 2], [4, 2, 3], [0, 0, 99],
];

function complete(rows) {
  return Array.isArray(rows) && rows.length === expected.length &&
    rows.every((row, i) => row && typeof row.step === "string" && row.step.trim() && Object.keys(row).length === 4 &&
      isDeepStrictEqual([row.profiles, row.events, row.confirmedAbsent], expected[i]));
}

// Only the timestamp and namespace come from the file. Never replay captured payloads.
function projection(proof, mode) {
  const run = proof?.run;
  const match = typeof run === "string" && /^([1-9]\d{12})-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.exec(run);
  if (!match || Object.keys(proof).length !== 4 || proof.transport !== "loopback-http" ||
      proof.liveProvider !== false || !complete(proof.checkpoints)) {
    throw new Error("Invalid Stage 1 proof");
  }
  const ms = Number(match[1]);
  const age = Date.now() - ms;
  if (mode === "send-test" && (age < 0 || age > 15 * 60_000)) throw new Error("Stage 1 proof outside send window");
  const id = suffix => "ac1-" + match[2] + "-" + suffix;
  const timestamp = Math.floor(ms / 1000);
  const web = { externalId: id("web-1"), events: [
    { metric: "Product Added", timestamp, properties: {
      AddedItemProductID: "sku-17", AddedItemProductName: "Canvas tote", AddedItemPrice: 24,
    } },
    { metric: "Product Viewed", timestamp, properties: { ProductID: "sku-17", ProductName: "Canvas tote", Price: 24 } },
  ] };
  const warehouse = [
    { externalId: id("wh-1"), firstName: "Updated", events: [] },
    { externalId: id("wh-101"), firstName: "Recovered", events: [] },
    { externalId: id("bq-1"), firstName: "Changed", events: [] },
  ];
  return { time: new Date(ms), profiles: [web, ...warehouse], absent: ["web-2", "wh-2", "wh-3"].map(id) };
}

async function sendTest({ apiKey, fetch }, { profiles, time }) {
  const [web, updated, recovered, bigquery] = profiles;
  const profile = ({ externalId, firstName }) => ({
    type: "profile", attributes: { external_id: externalId, ...(firstName && { first_name: firstName }) },
  });
  const [added, viewed] = web.events.map(({ metric, properties }, index) => ({
    type: "event", attributes: {
      unique_id: web.externalId + "-" + index, time: time.toISOString(), properties,
      profile: { data: profile(web) },
      metric: { data: { type: "metric", attributes: { name: metric } } },
    },
  }));
  // Repeating the same event is deliberate. Only readback can establish deduplication.
  const writes = [
    [profile(web), 201], [added, 202], [added, 202], [viewed, 202],
    [profile(updated), 201], [profile({ ...recovered, firstName: "New" }), 201],
    [profile(recovered), 200], [profile(bigquery), 201],
  ];
  for (const [data, status] of writes) {
    const endpoint = data.type === "event" ? "events" : "profile-import";
    const result = await klaviyoAdapter.send([{
      item: { endpoint, body: { data } }, eventId: data.attributes.unique_id ?? data.attributes.external_id,
      vendorEventName: data.attributes.metric?.data.attributes.name ?? endpoint, matchInputs: ["external_id"],
    }], {
      config: { revision: "2026-10-15" }, credentials: { private_api_key: apiKey }, testMode: false, now: time,
      fetch: (url, options) => fetch(url, { ...options, redirect: "error" }),
    });
    if (!result.outcomes[0]?.ok || result.http[0]?.status !== status) throw new Error("Unexpected Klaviyo write result");
  }
  return { writes: writes.length };
}

export async function qualify({ mode, proof, accountId, apiKey, fetch, file }) {
  const target = { accountId, apiKey, fetch };
  if (mode === "target" && proof === undefined) {
    await verifyTarget(target);
    return { writes: 0 };
  }
  if (mode !== "send-test" && mode !== "readback") throw new Error("Invalid qualification mode");
  const plan = projection(proof, mode);
  const { profiles, absent } = plan;
  if (mode === "readback") return verifyReadback({ ...target, profiles, absent });
  await verifyReadback({ ...target, profiles: [], absent: [...profiles.map(row => row.externalId), ...absent] });
  // Two local operators can both observe an empty receiver before its first write is visible.
  // Keep the claim even on timeout. Readback is still safe after an uncertain response.
  if (typeof file !== "string" || !file) throw new Error("Missing proof file");
  await writeFile(file + ".send-claimed", "Use --readback for this run.\n", { flag: "wx", mode: 0o600 });
  try {
    return await sendTest(target, plan);
  } catch {
    throw new Error("Klaviyo write failed");
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const [flag, file] = args;
    if (!(flag === "--target" && args.length === 1) &&
        !(["--send-test", "--readback"].includes(flag) && args.length === 2)) throw new Error();
    const counts = await qualify({
      mode: flag.slice(2), proof: file ? JSON.parse(await readFile(file, "utf8")) : undefined,
      accountId: process.env.CONNECTIONS_SANDBOX_KLAVIYO_ACCOUNT_ID,
      apiKey: process.env.CONNECTIONS_SANDBOX_KLAVIYO_PRIVATE_API_KEY,
      fetch: globalThis.fetch,
      file,
    });
    console.log(JSON.stringify(counts));
  } catch (error) {
    let stage = "arguments or proof";
    if (error.code === "EEXIST") stage = "previous send claim";
    if (/^Klaviyo readback failed at (configuration|accounts|flows)$/.test(error.message)) stage = "target";
    else if (error.message.startsWith("Klaviyo readback failed at ")) stage = "readback";
    else if (error.message === "Klaviyo write failed") stage = "write";
    console.error("Klaviyo qualification stopped at " + stage + ". Check readback before further writes.");
    process.exitCode = 1;
  }
}
