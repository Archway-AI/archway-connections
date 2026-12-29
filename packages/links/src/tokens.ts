import { visitorStyle } from "./visitor-style.ts";
// Signed unified click + Universal Link tokens, base62 short codes, safe redirect validation,
// and App-Store-compliant deterministic deferred deep linking (zero covert IP/UA fingerprinting).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const APP_SCHEME_RE = /^[a-z][a-z0-9+.-]{1,31}:\/\//i;
const FORBIDDEN_SCHEME_RE = /^(?:javascript|data|file|vbscript|blob|about):/i;
const ANDROID_PKG_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;

export function generateShortCode(length = 8): string {
  const targetLen = Math.max(6, Math.min(32, Math.floor(length)));
  let out = "";
  while (out.length < targetLen) {
    const bytes = randomBytes(targetLen * 2);
    for (let i = 0; i < bytes.length && out.length < targetLen; i++) {
      const b = bytes[i]!;
      // Rejection sampling below 248 (= 4 * 62) eliminates modulo bias.
      if (b < 248) out += BASE62[b % 62];
    }
  }
  return out;
}

export function validateSafeLinkUrl(
  raw: string,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return { ok: false, error: "invalid_link_url" };
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return { ok: false, error: "control_chars_forbidden" };
  }
  if (FORBIDDEN_SCHEME_RE.test(trimmed)) return { ok: false, error: "unsafe_url_scheme" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "invalid_link_url" };
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return { ok: false, error: "link_url_must_be_https" };
  }
  return { ok: true, url: parsed.toString() };
}

export function validateSafeAppRoute(
  raw?: string | null,
): { readonly ok: true; readonly route?: string } | { readonly ok: false; readonly error: string } {
  if (!raw || !raw.trim()) return { ok: true };
  const trimmed = raw.trim();
  if (trimmed.length > 1024) return { ok: false, error: "app_route_too_long" };
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return { ok: false, error: "control_chars_forbidden" };
  }
  if (FORBIDDEN_SCHEME_RE.test(trimmed)) return { ok: false, error: "unsafe_app_route_scheme" };
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.startsWith("/\\") && !trimmed.includes("\\")) {
    return { ok: true, route: trimmed };
  }
  if (APP_SCHEME_RE.test(trimmed)) {
    return { ok: true, route: trimmed };
  }
  return { ok: false, error: "invalid_app_route" };
}

export interface SignedLinkTokenPayload {
  readonly workspaceId: string;
  readonly linkId: string;
  readonly code: string;
  readonly profileId?: string;
  readonly campaignId?: string;
  readonly exp: number;
}

export function mintSignedLinkToken(payload: SignedLinkTokenPayload, hmacSecret: string): string {
  if (!hmacSecret || hmacSecret.length < 16) {
    throw new Error("mintSignedLinkToken requires an hmacSecret of at least 16 characters.");
  }
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", hmacSecret).update(`archway-link-v1:${encoded}`, "utf8").digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifySignedLinkToken(
  token: string,
  hmacSecret: string,
  nowSec = Math.floor(Date.now() / 1000),
): { readonly ok: true; readonly payload: SignedLinkTokenPayload } | { readonly ok: false; readonly error: string } {
  const parts = token.trim().split(".");
  if (parts.length !== 2) return { ok: false, error: "malformed_token" };
  const [encoded, sig] = parts as [string, string];
  if (!encoded || !sig) return { ok: false, error: "malformed_token" };
  const expected = createHmac("sha256", hmacSecret).update(`archway-link-v1:${encoded}`, "utf8").digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, error: "invalid_signature" };
  }
  let parsed: SignedLinkTokenPayload;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as SignedLinkTokenPayload;
  } catch {
    return { ok: false, error: "invalid_payload" };
  }
  if (
    !parsed ||
    typeof parsed.workspaceId !== "string" ||
    typeof parsed.linkId !== "string" ||
    typeof parsed.code !== "string" ||
    typeof parsed.exp !== "number"
  ) {
    return { ok: false, error: "invalid_payload" };
  }
  if (nowSec > parsed.exp) {
    return { ok: false, error: "token_expired" };
  }
  return { ok: true, payload: parsed };
}

/** Deterministic Google Play Install Referrer URL (zero fingerprinting). */
export function buildPlayStoreDeferredUrl(androidPackage: string, deferredToken: string): string {
  const pkg = androidPackage.trim();
  if (!ANDROID_PKG_RE.test(pkg)) throw new Error(`Invalid Android package: ${pkg}`);
  const tok = deferredToken.trim();
  if (!/^[A-Za-z0-9._-]{8,128}$/.test(tok)) throw new Error("Invalid deferred link token.");
  const referrer = encodeURIComponent(`archway_dl=${tok}`);
  return `https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}&referrer=${referrer}`;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * App Store Guideline 5.1.2 compliant iOS fallback page:
 * - Zero covert IP/UA device fingerprinting.
 * - Explicit user-initiated token copy for UIPasteControl / manual handoff + App Store & Web fallback links.
 */
export function buildAppStoreFallbackHtml(params: {
  readonly brandName: string;
  readonly appStoreUrl: string;
  readonly webFallbackUrl: string;
  readonly deferredToken: string;
  readonly scriptNonce?: string;
}): string {
  const appUrlCheck = validateSafeLinkUrl(params.appStoreUrl);
  const webUrlCheck = validateSafeLinkUrl(params.webFallbackUrl);
  if (!appUrlCheck.ok || !webUrlCheck.ok) {
    throw new Error("buildAppStoreFallbackHtml requires safe HTTPS appStoreUrl and webFallbackUrl.");
  }
  const brand = escapeHtml(params.brandName.trim() || "App");
  const appHref = escapeHtml(appUrlCheck.url);
  const webHref = escapeHtml(webUrlCheck.url);
  const tok = escapeHtml(params.deferredToken.trim());
  const handoffValue = `archway_dl:${tok}`;
  const nonceAttr =
    params.scriptNonce && /^[A-Za-z0-9+/=-]{16,128}$/.test(params.scriptNonce)
      ? ` nonce="${escapeHtml(params.scriptNonce)}"`
      : "";
  const copyScript = nonceAttr
    ? `\n  <script${nonceAttr}>(function(){var b=document.getElementById("copy-btn"),i=document.getElementById("handoff-code"),s=document.getElementById("copy-status");if(!b||!i||!s)return;b.addEventListener("click",async function(){try{await navigator.clipboard.writeText(i.value);s.textContent="Code copied";s.dataset.state="copied";}catch{i.focus();i.select();s.textContent="Could not copy. Select the code to copy it.";s.dataset.state="failed";}});})();</script>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>Open ${brand}</title>
  <style>
    ${visitorStyle}
    main{max-width:440px}
    label{font-weight:500;display:grid;gap:6px;width:100%;min-width:0}
    input.code{width:100%;min-width:0;font:400 15px "Instrument Sans",sans-serif;color:inherit;background:var(--paper);border:1px solid light-dark(#918a85,#858588);padding:8px 12px;border-radius:6px}
    .btn{text-align:center;padding:6px 12px;min-height:32px;border-radius:6px;font:inherit;font-size:13px;font-weight:500;text-decoration:none;cursor:pointer;border:1px solid var(--line);background:var(--paper);color:var(--ink)}
    .primary{background:var(--ink);color:var(--paper);border-color:var(--ink)}
    .status[data-state="copied"]::before{content:"";display:inline-block;width:6px;height:6px;margin-right:7px;vertical-align:middle;border-radius:50%;background:light-dark(#116837,#59c889)}
    .status:empty{display:none}
    .status[data-state="failed"]{color:light-dark(#b91c1c,#f87171)}
    input.code:focus-visible{outline:1px solid var(--ink);outline-offset:0}
    :focus-visible{outline:2px solid CanvasText;outline-offset:2px}
  </style>
</head>
<body>
  <header>${brand}</header>
  <main>
    <h1>Continue in ${brand}</h1>
    <p>Copy the handoff code before opening the App Store. After installing, allow paste to continue where you left off.</p>
    <label for="handoff-code">Handoff code
      <input id="handoff-code" class="code" type="text" readonly value="${handoffValue}" data-archway-deferred-token="${tok}" />
    </label>
    <p id="copy-status" class="status" role="status"></p>
    ${nonceAttr ? '<button id="copy-btn" class="btn secondary" type="button">Copy handoff code</button>' : ""}
    <a class="btn primary" href="${appHref}" rel="noopener noreferrer">Get the App on the App Store</a>
    <a class="btn link" href="${webHref}" rel="noopener noreferrer">Continue in mobile web browser</a>
  </main>${copyScript}
</body>
</html>`;
}
