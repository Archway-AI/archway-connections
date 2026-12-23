import assert from "node:assert/strict";
import { test } from "node:test";
import { EnvCredentialSource, MissingCredentials } from "./credentials.ts";

const owner = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const other = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeef";
const request = (workspaceId: string, ref: string | null = "shop") =>
  ({ workspaceId, destinationId: "d", type: "webhook", ref, keys: ["signing_secret"] });
const env = {
  CONNECTIONS_WS_AAAAAAAA_BBBB_CCCC_DDDD_EEEEEEEEEEEE_SHOP_WEBHOOK_SIGNING_SECRET: "scoped",
  CONNECTIONS_SHOP_WEBHOOK_SIGNING_SECRET: "legacy",
  CONNECTIONS_WEBHOOK_SIGNING_SECRET: "default",
};

test("identical credential refs are private to the exact workspace", async () => {
  const source = new EnvCredentialSource(env, { requireRef: true });
  for (const ref of ["shop", "env:shop"]) {
    for (const id of [other, owner.replaceAll("-", "_"), "", owner.toUpperCase()]) {
      await assert.rejects(source.get(request(id, ref)), new MissingCredentials(["signing_secret"]));
    }
    assert.equal((await source.get(request(owner, ref))).signing_secret, "scoped");
  }
  await assert.rejects(source.get(request(owner, null)), /credential_ref/);
  await assert.rejects(new EnvCredentialSource(env).get(request(owner, null)), MissingCredentials);
});

test("legacy credentials require a single matching workspace and cannot address scoped names", async () => {
  const source = new EnvCredentialSource(env, { singleWorkspaceId: owner });
  await assert.rejects(source.get(request(other)), MissingCredentials);
  await assert.rejects(source.get(request(other, null)), MissingCredentials);
  await assert.rejects(source.get(request(owner, "env:ws_aaaaaaaa_bbbb_cccc_dddd_eeeeeeeeeeee_shop")), MissingCredentials);
  assert.equal((await source.get(request(owner))).signing_secret, "legacy");
  assert.equal((await source.get(request(owner, null))).signing_secret, "default");
});

test("non-UUID SDK IDs preserve case and cannot absorb part of a ref", async () => {
  const source = new EnvCredentialSource({
    CONNECTIONS_WS_ID6100_SHOP_WEBHOOK_SIGNING_SECRET: "lower",
    CONNECTIONS_WS_ID4100_SHOP_WEBHOOK_SIGNING_SECRET: "upper",
    CONNECTIONS_WS_ID61005F006200_SHOP_WEBHOOK_SIGNING_SECRET: "longer",
  });
  assert.equal((await source.get(request("a"))).signing_secret, "lower");
  assert.equal((await source.get(request("A"))).signing_secret, "upper");
  assert.equal((await source.get(request("a_b"))).signing_secret, "longer");
  await assert.rejects(source.get(request("a", "b_shop")), MissingCredentials);
});
