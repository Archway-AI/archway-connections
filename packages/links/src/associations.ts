// Managed iOS Universal Links (apple-app-site-association) & Android App Links (assetlinks.json)
// generators and custom-domain live verifiers.

const APPLE_TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{1,127}$/;
const ANDROID_PKG_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;
const SHA256_FP_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

export interface AppleAssociationConfig {
  readonly teamId: string;
  readonly bundleIds: readonly string[];
  readonly paths?: readonly string[];
  readonly appClipIds?: readonly string[];
}

export interface AppleAppSiteAssociationDocument {
  readonly applinks: {
    readonly details: readonly {
      readonly appIDs: readonly string[];
      readonly components: readonly { readonly "/": string }[];
    }[];
  };
  readonly appclips?: {
    readonly apps: readonly string[];
  };
}

export interface AndroidAssetLinksConfig {
  readonly packageName: string;
  readonly sha256CertFingerprints: readonly string[];
}

export interface AndroidAssetLinkStatement {
  readonly relation: readonly ["delegate_permission/common.handle_all_urls"];
  readonly target: {
    readonly namespace: "android_app";
    readonly package_name: string;
    readonly sha256_cert_fingerprints: readonly string[];
  };
}

export function buildAppleAppSiteAssociation(config: AppleAssociationConfig): AppleAppSiteAssociationDocument {
  const teamId = config.teamId.trim().toUpperCase();
  if (!APPLE_TEAM_ID_RE.test(teamId)) {
    throw new Error("Invalid Apple Team ID (expected 10 uppercase alphanumeric characters).");
  }
  if (config.bundleIds.length === 0) {
    throw new Error("At least one Apple bundle ID is required.");
  }
  const appIDs = config.bundleIds.map((raw) => {
    const b = raw.trim();
    if (!BUNDLE_ID_RE.test(b)) throw new Error(`Invalid Apple bundle ID: ${b}`);
    return `${teamId}.${b}`;
  });
  const rawPaths = config.paths && config.paths.length > 0 ? config.paths : ["/l/*", "/go/*"];
  const components = rawPaths.map((p) => {
    const clean = p.trim();
    if (!clean.startsWith("/") || clean.length > 256 || /[\r\n\0]/.test(clean)) {
      throw new Error(`Invalid AASA path pattern: ${clean}`);
    }
    return { "/": clean };
  });

  const appClipApps = (config.appClipIds ?? []).map((raw) => {
    const b = raw.trim();
    if (!BUNDLE_ID_RE.test(b)) throw new Error(`Invalid Apple App Clip bundle ID: ${b}`);
    return `${teamId}.${b}`;
  });

  return {
    applinks: {
      details: [{ appIDs, components }],
    },
    ...(appClipApps.length > 0 ? { appclips: { apps: appClipApps } } : {}),
  };
}

export function buildAndroidAssetLinks(config: AndroidAssetLinksConfig): readonly AndroidAssetLinkStatement[] {
  const pkg = config.packageName.trim();
  if (!ANDROID_PKG_RE.test(pkg)) {
    throw new Error(`Invalid Android package name: ${pkg}`);
  }
  if (config.sha256CertFingerprints.length === 0) {
    throw new Error("At least one SHA-256 signing certificate fingerprint is required.");
  }
  const fingerprints = config.sha256CertFingerprints.map((raw) => {
    const fp = raw.trim().toUpperCase();
    if (!SHA256_FP_RE.test(fp)) {
      throw new Error("Invalid Android SHA-256 certificate fingerprint (expected 32 colon-separated hex bytes).");
    }
    return fp;
  });

  return [
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: pkg,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ];
}

export interface DomainVerificationCheck {
  readonly checked: boolean;
  readonly ok: boolean;
  readonly status?: number;
  readonly reason?: string;
}

export interface DomainVerificationResult {
  readonly ok: boolean;
  readonly origin: string;
  readonly apple: DomainVerificationCheck;
  readonly android: DomainVerificationCheck;
}

function isLikelyInternalHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/(?<!\.)\.+$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(unbracketed)) {
    const [a, b] = unbracketed.split(".").map(Number) as [number, number, number, number];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return true;
    }
  }
  if (unbracketed.includes(":")) {
    // Reject literal IPv6 on direct verification unless caller explicitly pins via SSRF-aware fetch.
    return true;
  }
  return false;
}

function normalizeVerificationOrigin(rawDomainOrOrigin: string, allowLoopback: boolean): string | null {
  const trimmed = rawDomainOrOrigin.trim().replace(/\/+$/, "");
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const isLoopback =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
  if (parsed.protocol !== "https:" && !(allowLoopback && isLoopback)) return null;
  if (!allowLoopback && isLikelyInternalHostname(parsed.hostname)) return null;
  return parsed.origin;
}

export async function verifyCustomLinkDomain(
  domainOrOrigin: string,
  expected: {
    readonly apple?: AppleAssociationConfig;
    readonly android?: AndroidAssetLinksConfig;
  },
  options: {
    readonly allowLoopback?: boolean;
    readonly timeoutMs?: number;
    readonly fetch?: typeof fetch;
  } = {},
): Promise<DomainVerificationResult> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const origin = normalizeVerificationOrigin(domainOrOrigin, options.allowLoopback === true);
  if (!origin) {
    return {
      ok: false,
      origin: domainOrOrigin,
      apple: { checked: false, ok: false, reason: "invalid_domain_origin" },
      android: { checked: false, ok: false, reason: "invalid_domain_origin" },
    };
  }

  let appleCheck: DomainVerificationCheck = { checked: false, ok: true };
  if (expected.apple) {
    const want = buildAppleAppSiteAssociation(expected.apple);
    const wantIds = want.applinks.details[0]?.appIDs ?? [];
    const wantPaths = (want.applinks.details[0]?.components ?? []).map((c) => c["/"]);
    const wantAppClips = want.appclips?.apps ?? [];
    try {
      const res = await fetchImpl(`${origin}/.well-known/apple-app-site-association`, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status !== 200) {
        appleCheck = { checked: true, ok: false, status: res.status, reason: `expected_200_no_redirect_got_${res.status}` };
      } else {
        const body = (await res.json().catch(() => null)) as AppleAppSiteAssociationDocument | null;
        const details = Array.isArray(body?.applinks?.details) ? body.applinks.details : [];
        const allAppsAndPathsMatched = wantIds.every((id) =>
          details.some((d) => {
            if (!Array.isArray(d.appIDs) || !d.appIDs.includes(id)) return false;
            const compPaths = new Set(
              (Array.isArray(d.components) ? d.components : [])
                .map((c: unknown) =>
                  c && typeof c === "object" && typeof (c as Record<string, unknown>)["/"] === "string"
                    ? String((c as Record<string, unknown>)["/"])
                    : null,
                )
                .filter((p: string | null): p is string => p !== null),
            );
            return wantPaths.every((wp) => compPaths.has(wp));
          }),
        );
        const foundClips = new Set(Array.isArray(body?.appclips?.apps) ? body.appclips.apps : []);
        const allClipsMatched = wantAppClips.every((clip) => foundClips.has(clip));
        if (!allAppsAndPathsMatched) {
          appleCheck = { checked: true, ok: false, status: 200, reason: "missing_expected_apple_app_ids_or_components" };
        } else if (!allClipsMatched) {
          appleCheck = { checked: true, ok: false, status: 200, reason: "missing_expected_apple_app_clips" };
        } else {
          appleCheck = { checked: true, ok: true, status: 200 };
        }
      }
    } catch {
      appleCheck = { checked: true, ok: false, reason: "aasa_fetch_failed" };
    }
  }

  let androidCheck: DomainVerificationCheck = { checked: false, ok: true };
  if (expected.android) {
    const want = buildAndroidAssetLinks(expected.android)[0]!;
    try {
      const res = await fetchImpl(`${origin}/.well-known/assetlinks.json`, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status !== 200) {
        androidCheck = { checked: true, ok: false, status: res.status, reason: `expected_200_no_redirect_got_${res.status}` };
      } else {
        const body = (await res.json().catch(() => null)) as readonly AndroidAssetLinkStatement[] | null;
        const matched =
          Array.isArray(body) &&
          body.some(
            (stmt) =>
              Array.isArray(stmt?.relation) &&
              stmt.relation.includes("delegate_permission/common.handle_all_urls") &&
              stmt?.target?.namespace === "android_app" &&
              stmt?.target?.package_name === want.target.package_name &&
              Array.isArray(stmt.target.sha256_cert_fingerprints) &&
              want.target.sha256_cert_fingerprints.every((fp) =>
                stmt.target.sha256_cert_fingerprints.map((x: string) => x.toUpperCase()).includes(fp),
              ),
          );
        androidCheck = matched
          ? { checked: true, ok: true, status: 200 }
          : { checked: true, ok: false, status: 200, reason: "missing_expected_android_assetlink" };
      }
    } catch {
      androidCheck = { checked: true, ok: false, reason: "assetlinks_fetch_failed" };
    }
  }

  return {
    ok: appleCheck.ok && androidCheck.ok,
    origin,
    apple: appleCheck,
    android: androidCheck,
  };
}
