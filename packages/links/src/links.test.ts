import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  buildAndroidAssetLinks,
  buildAppStoreFallbackHtml,
  buildAppleAppSiteAssociation,
  buildPlayStoreDeferredUrl,
  generateShortCode,
  mintSignedLinkToken,
  renderQrSvg,
  validateSafeAppRoute,
  validateSafeLinkUrl,
  verifyCustomLinkDomain,
  verifySignedLinkToken,
} from "./index.ts";

const VALID_SHA256_FP = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0").toUpperCase()).join(":");

describe("@archwayai/connections-links core engine", () => {
  it("builds valid Apple AASA & Android assetlinks.json and rejects invalid Team IDs or fingerprints", () => {
    const aasa = buildAppleAppSiteAssociation({
      teamId: "AB12CD34EF",
      bundleIds: ["com.northwind.shop"],
      paths: ["/l/*", "/go/*"],
      appClipIds: ["com.northwind.shop.Clip"],
    });
    assert.deepEqual(aasa.applinks.details[0]?.appIDs, ["AB12CD34EF.com.northwind.shop"]);
    assert.deepEqual(aasa.applinks.details[0]?.components, [{ "/": "/l/*" }, { "/": "/go/*" }]);
    assert.deepEqual(aasa.appclips?.apps, ["AB12CD34EF.com.northwind.shop.Clip"]);

    assert.throws(() => buildAppleAppSiteAssociation({ teamId: "bad!", bundleIds: ["com.a.b"] }));

    const assetLinks = buildAndroidAssetLinks({
      packageName: "com.northwind.shop",
      sha256CertFingerprints: [VALID_SHA256_FP],
    });
    assert.equal(assetLinks.length, 1);
    assert.deepEqual(assetLinks[0]?.relation, ["delegate_permission/common.handle_all_urls"]);
    assert.equal(assetLinks[0]?.target.package_name, "com.northwind.shop");
    assert.deepEqual(assetLinks[0]?.target.sha256_cert_fingerprints, [VALID_SHA256_FP]);

    assert.throws(() =>
      buildAndroidAssetLinks({ packageName: "com.northwind.shop", sha256CertFingerprints: ["not-a-fingerprint"] }),
    );
  });

  it("verifies custom domain AASA & assetlinks.json against loopback server and blocks redirects", async () => {
    const expectedAasa = buildAppleAppSiteAssociation({
      teamId: "AB12CD34EF",
      bundleIds: ["com.northwind.shop"],
    });
    const expectedAndroid = buildAndroidAssetLinks({
      packageName: "com.northwind.shop",
      sha256CertFingerprints: [VALID_SHA256_FP],
    });

    let redirectAasa = false;
    const server = http.createServer((req, res) => {
      if (req.url === "/.well-known/apple-app-site-association") {
        if (redirectAasa) {
          res.statusCode = 302;
          res.setHeader("location", "/other");
          res.end();
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(expectedAasa));
        return;
      }
      if (req.url === "/.well-known/assetlinks.json") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(expectedAndroid));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;

    try {
      const ok = await verifyCustomLinkDomain(
        `http://127.0.0.1:${port}`,
        {
          apple: { teamId: "AB12CD34EF", bundleIds: ["com.northwind.shop"] },
          android: { packageName: "com.northwind.shop", sha256CertFingerprints: [VALID_SHA256_FP] },
        },
        { allowLoopback: true },
      );
      assert.equal(ok.ok, true);
      assert.equal(ok.apple.ok, true);
      assert.equal(ok.android.ok, true);

      redirectAasa = true;
      const redirFail = await verifyCustomLinkDomain(
        `http://127.0.0.1:${port}`,
        { apple: { teamId: "AB12CD34EF", bundleIds: ["com.northwind.shop"] } },
        { allowLoopback: true },
      );
      assert.equal(redirFail.ok, false);
      assert.equal(redirFail.apple.ok, false);

      // Missing AASA components or App Clips, and Android statement lacking handle_all_urls relation must fail!
      redirectAasa = false;
      const missingClip = await verifyCustomLinkDomain(
        `http://127.0.0.1:${port}`,
        { apple: { teamId: "AB12CD34EF", bundleIds: ["com.northwind.shop"], appClipIds: ["com.northwind.shop.Clip"] } },
        { allowLoopback: true },
      );
      assert.equal(missingClip.ok, false);
      assert.equal(missingClip.apple.reason, "missing_expected_apple_app_clips");

      const missingPath = await verifyCustomLinkDomain(
        `http://127.0.0.1:${port}`,
        { apple: { teamId: "AB12CD34EF", bundleIds: ["com.northwind.shop"], paths: ["/unlisted/*"] } },
        { allowLoopback: true },
      );
      assert.equal(missingPath.ok, false);
      assert.equal(missingPath.apple.reason, "missing_expected_apple_app_ids_or_components");

      const badRelationCheck = await verifyCustomLinkDomain(
        `http://127.0.0.1:${port}`,
        { android: { packageName: "com.northwind.shop", sha256CertFingerprints: [VALID_SHA256_FP] } },
        {
          allowLoopback: true,
          fetch: async () =>
            new Response(
              JSON.stringify([
                {
                  relation: ["delegate_permission/common.get_login_creds"],
                  target: {
                    namespace: "android_app",
                    package_name: "com.northwind.shop",
                    sha256_cert_fingerprints: [VALID_SHA256_FP],
                  },
                },
              ]),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        },
      );
      assert.equal(badRelationCheck.ok, false);
      assert.equal(badRelationCheck.android.ok, false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("validates URLs/routes, mints & verifies HMAC signed tokens, builds deterministic Play/iOS deferred helpers", () => {
    assert.equal(validateSafeLinkUrl("https://northwind.example/cart?x=1").ok, true);
    assert.equal(validateSafeLinkUrl("javascript:alert(1)").ok, false);
    assert.equal(validateSafeLinkUrl("http://insecure.example/x").ok, false);
    assert.equal(validateSafeAppRoute("/products/vase-1").ok, true);
    assert.equal(validateSafeAppRoute("northwind://products/vase-1").ok, true);
    assert.equal(validateSafeAppRoute("javascript:alert(1)").ok, false);
    assert.equal(validateSafeAppRoute("/\\attacker.example/product").ok, false);
    assert.equal(validateSafeAppRoute("//attacker.example/product").ok, false);

    const code = generateShortCode(8);
    assert.match(code, /^[A-Za-z0-9]{8}$/);

    const secret = "links_hmac_secret_at_least_32_bytes_long_0001";
    const token = mintSignedLinkToken(
      {
        workspaceId: "11111111-1111-4111-8111-111111111111",
        linkId: "22222222-2222-4222-8222-222222222222",
        code,
        exp: 1_800_000_000,
      },
      secret,
    );
    const verified = verifySignedLinkToken(token, secret, 1_799_999_000);
    assert.equal(verified.ok, true);
    if (verified.ok) {
      assert.equal(verified.payload.code, code);
    }
    assert.equal(verifySignedLinkToken(`${token}x`, secret, 1_799_999_000).ok, false);
    assert.equal(verifySignedLinkToken(token, secret, 1_800_000_001).ok, false);

    const playUrl = buildPlayStoreDeferredUrl("com.northwind.shop", "dl_tok_abc123");
    assert.equal(
      playUrl,
      "https://play.google.com/store/apps/details?id=com.northwind.shop&referrer=archway_dl%3Ddl_tok_abc123",
    );

    const html = buildAppStoreFallbackHtml({
      brandName: "Northwind <Studio>",
      appStoreUrl: "https://apps.apple.com/app/id123456789",
      webFallbackUrl: "https://northwind.example/cart",
      deferredToken: "dl_ios_paste_999",
      scriptNonce: "YWJjZGVmZ2hpamtsbW5vcA==",
    });
    assert.ok(html.includes("Northwind &lt;Studio&gt;"), "HTML must escape brandName");
    assert.ok(html.includes("dl_ios_paste_999"));
    assert.ok(html.includes("Copy handoff code"));
    assert.ok(html.includes('nonce="YWJjZGVmZ2hpamtsbW5vcA=="'));
    assert.ok(html.includes("https://apps.apple.com/app/id123456789"));
  });

  it("renders valid zero-dependency ISO/IEC 18004 SVG QR codes deterministically", () => {
    const svg1 = renderQrSvg("https://go.northwind.example/l/a7K9x2mP");
    const svg2 = renderQrSvg("https://go.northwind.example/l/a7K9x2mP");
    assert.equal(svg1, svg2, "QR SVG output must be deterministic");
    assert.ok(svg1.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
    assert.ok(svg1.includes("<path d="));
    assert.ok(svg1.endsWith("</svg>"));

    const longSvg = renderQrSvg("https://go.northwind.example/l/a7K9x2mP?utm_source=packaging&utm_medium=qr&utm_campaign=spring_2026_vip");
    assert.ok(longSvg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
    assert.throws(() => renderQrSvg("x".repeat(500)));
  });
});
