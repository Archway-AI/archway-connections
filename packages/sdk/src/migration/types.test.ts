import assert from "node:assert/strict";
import { ADAPTERS, SEGMENT_TARGETS } from "@archwayai/connections-destinations";
import { describe, it } from "node:test";
import { EnvCredentialSource } from "../credentials.ts";
import { canonicalEventName, credentialEnvVar, MIGRATION_ADAPTERS, SEGMENT_RELAY_TARGETS } from "./index.ts";
import { isSecretKey } from "./types.ts";

describe("migration registries", () => {
  it("match the adapters and relay targets the worker actually runs", () => {
    for (const [type, entry] of Object.entries(MIGRATION_ADAPTERS)) {
      const adapter = ADAPTERS[type];
      assert.ok(adapter, type);
      assert.deepEqual(entry.credentialKeys, adapter.credentialKeys, type);
      const shape = (adapter.configSchema as unknown as { shape?: Record<string, unknown> }).shape;
      assert.ok(shape, `${type} config schema has no object shape`);
      assert.equal(entry.money, "money" in shape, type);
    }
    assert.deepEqual(SEGMENT_RELAY_TARGETS, SEGMENT_TARGETS);
  });
});

describe("credentialEnvVar", () => {
  it("names the variable EnvCredentialSource reads, for UUID and slug workspaces", async () => {
    for (const workspaceId of ["6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b", "acme-prod"]) {
      const name = credentialEnvVar(workspaceId, "segment_meta_capi", "meta", "access_token");
      const source = new EnvCredentialSource({ [name]: "resolved" }, { requireRef: true });
      const got = await source.get({ workspaceId, destinationId: "d", type: "meta", ref: "env:segment_meta_capi", keys: ["access_token"] });
      assert.deepEqual(got, { access_token: "resolved" });
    }
  });
});

describe("isSecretKey", () => {
  it("covers the credential names the three incumbents use and leaves IDs alone", () => {
    for (const key of ["apiKey", "secretKey", "sharedSecret", "accessToken", "access_token", "writeKey", "writeKeys", "private_api_key", "privateApiKey", "teamApiKey", "apiSecret", "api_secret", "password", "hmac_secret", "token", "clientSecret"]) {
      assert.equal(isSecretKey(key), true, key);
    }
    for (const key of ["pixelId", "pixel_id", "measurementId", "customerId", "datasetId", "publicKey", "public_api_key", "events", "conversion_value", "webhookUrl", "monkey"]) {
      assert.equal(isSecretKey(key), false, key);
    }
  });
});

describe("canonicalEventName", () => {
  it("matches the ingest boundary's naming", () => {
    assert.equal(canonicalEventName("Order Completed"), "purchase_observed");
    assert.equal(canonicalEventName("Order Completed", { server: true }), "purchase");
    assert.equal(canonicalEventName("checkout_completed"), "purchase_observed");
    assert.equal(canonicalEventName("Button Clicked"), "button_clicked");
    assert.equal(canonicalEventName("viewCart"), "view_cart");
    assert.equal(canonicalEventName("!!!"), null);
  });
});
