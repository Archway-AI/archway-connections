import assert from "node:assert/strict";
import test from "node:test";
import { ADAPTERS, googleAdsDataManagerAdapter as google } from "@archwayai/connections-destinations";
import { MissingCredentials } from "@archwayai/connections-sdk";
import { describeConnectorSelection, withDataManagerSelection } from "../src/connector-selection.ts";
import type { DataManagerGrant, DataManagerLease } from "../src/connector-selection.ts";

const request = { workspaceId: "a", destinationId: "dm", type: "google_ads_data_manager", ref: "account", keys: google.credentialKeys };
const action = { resourceName: "customers/1234567890/conversionActions/900", status: "ENABLED", type: "UPLOAD_CLICKS" };
const grant: DataManagerGrant = {
  kind: "native", active: true, type: "google_ads_data_manager", workspaceId: "a", destinationId: "dm", ref: "account",
  customerId: "1234567890", loginCustomerId: "1111111111", scopes: ["https://www.googleapis.com/auth/datamanager"], actions: [action],
};
const config = google.configSchema.parse({
  customerId: grant.customerId, loginCustomerId: grant.loginCustomerId, conversionActions: { purchase: action.resourceName },
});
const destination = {
  operatingAccount: { accountType: "GOOGLE_ADS", accountId: grant.customerId },
  loginAccount: { accountType: "GOOGLE_ADS", accountId: grant.loginCustomerId },
  productDestinationId: "900",
};
const mapped = { eventId: "example", vendorEventName: action.resourceName, matchInputs: [], item: { destination } };
const secrets = { client_id: "client-test", client_secret: "app-secret", refresh_token: "refresh-test" };
const base = { adapters: ADAPTERS, credentials: { async get() { return { other: "fallback" }; } } };

test("describes only public selections and rejects resource names owned by another customer", () => {
  const describe = (conversion: string) => describeConnectorSelection(google.type, { ...config, ...secrets, conversionActions: { purchase: conversion } });
  assert.deepEqual(describe("900"), {
    kind: "native", type: google.type, customerId: grant.customerId, loginCustomerId: grant.loginCustomerId, actions: [action.resourceName],
  });
  assert.equal(describe("customers/9999999999/conversionActions/900"), null);
  assert.equal(describeConnectorSelection("unknown", config), null);
  assert.deepEqual(describeConnectorSelection("segment", { targets: ["Klaviyo"] }), {
    kind: "bridge", type: "segment", targets: ["Klaviyo"], region: "us",
  });
});

test("checks the current account, generation, action and every mapped destination before any OAuth or ingest call", async () => {
  let current: DataManagerGrant | null = grant;
  let outage = false;
  let requests = 0;
  const lease: DataManagerLease = {
    credentials: secrets,
    async readGrant() {
      if (outage) throw new Error(secrets.refresh_token);
      return current;
    },
  };
  const checked = withDataManagerSelection(base, async () => lease);
  const adapter = checked.adapters[google.type]!;
  const credentials = await checked.credentials.get(request);
  const ctx = { config, credentials, now: new Date(), testMode: false, async fetch() { requests++; return new Response(null, { status: 500 }); } };
  async function blocked(items = [mapped], context = ctx, expected = "reauth") {
    const result = await adapter.send(items, context);
    assert.equal(requests, 0);
    assert.deepEqual(result.http, []);
    assert.equal(result.outcomes.length, items.length);
    for (const outcome of result.outcomes) {
      assert.ok(!outcome.ok);
      assert.equal(adapter.classify(outcome.error), expected);
    }
    assert.ok(!JSON.stringify(result).includes(secrets.refresh_token));
  }
  for (const override of [
    { active: false }, { workspaceId: "b" }, { destinationId: "elsewhere" }, { ref: "another" },
    { customerId: "9999999999" }, { loginCustomerId: undefined }, { scopes: ["https://www.googleapis.com/auth/adwords"] },
    { actions: [action, action] }, { actions: [{ ...action, type: "WEBPAGE" }] },
    { actions: [{ ...action, status: "REMOVED" }] }, { actions: [{ ...action, resourceName: "customers/2/conversionActions/900" }] },
  ]) {
    current = { ...grant, ...override };
    await blocked();
  }
  current = grant;
  await blocked([mapped], { ...ctx, credentials: { ...credentials } });
  await blocked([mapped], { ...ctx, config: { ...config, conversionActions: { purchase: "123" } } });
  await blocked([mapped, { ...mapped, item: { destination: { ...destination, productDestinationId: "901" } } }]);
  await blocked([{ ...mapped, item: { destination: { ...destination, loginAccount: destination.operatingAccount } } }]);
  current = null;
  await blocked();
  outage = true;
  await blocked([mapped], ctx, "retry");
});

test("no lookup fallback on a missing reference or lease and no raw provider errors", async () => {
  assert.throws(() => withDataManagerSelection({ ...base, adapters: {} }, async () => null), /native Data Manager/);
  const missing = withDataManagerSelection(base, async () => null);
  await assert.rejects(missing.credentials.get(request), MissingCredentials);
  const unavailable = withDataManagerSelection(base, async () => { throw new Error(secrets.client_secret); });
  await assert.rejects(unavailable.credentials.get({ ...request, ref: null }), MissingCredentials);
  await assert.rejects(unavailable.credentials.get(request), { message: "Google Ads credential lookup unavailable" });
  assert.equal(unavailable.adapters.segment, ADAPTERS.segment);
  assert.deepEqual(await unavailable.credentials.get({ ...request, type: "segment" }), { other: "fallback" });
});
