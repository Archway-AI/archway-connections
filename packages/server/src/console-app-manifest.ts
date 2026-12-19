import { normalizeUuidLower, parseStrictCanonicalHttpsUrl } from "./console-http.ts";

// Built dynamically to keep the repository strictly clean-room (zero literal live-key prefixes in source).
const RAW_SECRET_VALUE_RE = new RegExp(
  [
    "\\bre_(?:live|test)_[A-Za-z0-9]{8,}",
    `\\b(?:${"sk"}_${"live"}_|${"pk"}_${"live"}_|${"sk"}_${"test"}_|${"pk"}_${"test"}_|${"ghp"}_|${"gho"}_|${"xoxb"}-|${"xoxp"}-|whsec_)[A-Za-z0-9_-]{8,}`,
    "\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b",
    "\\bBearer\\s+\\S{8,}",
    ":\\/\\/[^/\\s:@]+:[^/\\s@]+@",
    "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----",
  ].join("|"),
);

function containsRawSecretValue(value: unknown, depth = 0): boolean {
  if (depth > 12 || value === null || value === undefined) return false;
  if (typeof value === "string") return RAW_SECRET_VALUE_RE.test(value);
  if (Array.isArray(value)) return value.some((item) => containsRawSecretValue(item, depth + 1));
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (containsRawSecretValue(v, depth + 1)) return true;
    }
  }
  return false;
}

export const CONSOLE_APP_SCHEMA_ID = "archway.console-app.v1" as const;

export const APP_SLUG_RE = /^[a-z][a-z0-9_-]{1,63}$/;
const CONFIG_SCHEMA_RE = /^archway\.[a-z][a-z0-9_-]{1,47}\.config\.v[1-9]\d*$/;
const ROUTE_PATH_RE = /^\/[A-Za-z0-9._~/-]{0,127}$/;
const DEEP_LINK_KEY_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const DEEP_LINK_STATIC_SEG_RE = /^[A-Za-z0-9._~-]{1,64}$/;
const DEEP_LINK_PARAM_SEG_RE = /^\{([A-Za-z][A-Za-z0-9_]{0,31})\}$/;
const DEEP_LINK_PARAM_VAL_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const RESERVED_PROTO_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
]);
const LOCAL_ROLE_RE = /^[a-z][a-z0-9_:-]{0,63}$/;
const STORE_SCOPE_PREFIX = "store:";
const STORE_SCOPE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Canonical store-bindable first-party Estate app slugs (`console_store_app_bindings`). */
export const ESTATE_STORE_APP_SLUGS = [
  "commerce",
  "subscriptions",
  "convert",
  "reviews",
  "campaigns",
  "connections",
  "pixel",
  "links",
  "attribution",
  "helpdesk",
  "content",
  "merlin",
] as const;

export type EstateStoreAppSlug = (typeof ESTATE_STORE_APP_SLUGS)[number];

/** Canonical org-level (non-store-scoped) Console control-plane app slugs. */
export const ESTATE_ORG_APP_SLUGS = ["connect"] as const;
export type EstateOrgAppSlug = (typeof ESTATE_ORG_APP_SLUGS)[number];

export const CONSOLE_APP_CATEGORIES = [
  "commerce",
  "growth",
  "data",
  "support",
  "content",
  "analytics",
  "platform",
] as const;
export type ConsoleAppCategory = (typeof CONSOLE_APP_CATEGORIES)[number];

export const CONSOLE_STORE_SCOPES = ["required", "optional", "none"] as const;
export type ConsoleStoreScope = (typeof CONSOLE_STORE_SCOPES)[number];

export const CONSOLE_ACTOR_KINDS = ["person", "agent"] as const;
export type ConsoleActorKind = (typeof CONSOLE_ACTOR_KINDS)[number];

export const CONSOLE_ORG_ROLES = ["owner", "admin", "member", "viewer"] as const;
export type ConsoleOrgRole = (typeof CONSOLE_ORG_ROLES)[number];

export type ConsoleAppTier = 1 | 2 | 3;

export const CONNECTIONS_CONSOLE_ACTOR_KINDS = ["person"] as const;
export const CONNECTIONS_CONSOLE_ALLOWED_ROLES = ["owner", "admin", "member", "viewer"] as const;
export const CONNECTIONS_CONSOLE_ROLE_MAP: Readonly<Record<ConsoleOrgRole, "operator" | "read_only">> =
  Object.freeze({
    owner: "operator",
    admin: "operator",
    member: "read_only",
    viewer: "read_only",
  });

export const CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS = ["CONNECTIONS_ADMIN_KEY"] as const;

export interface ConsoleAppSurfaces {
  readonly studioUrl: string;
  readonly apiBaseUrl: string;
  readonly healthPath: string;
  readonly readyPath: string;
  readonly configBasePath?: string | undefined;
  readonly mcpPath?: string | undefined;
}

export interface ConsoleAppAuthContract {
  readonly mode: "oidc_jwt_v1";
  readonly actorKinds: readonly ConsoleActorKind[];
  readonly allowedRoles: readonly ConsoleOrgRole[];
  readonly roleMap?: Readonly<Partial<Record<ConsoleOrgRole, string>>> | undefined;
}

export interface ConsoleAppConfigContract {
  readonly schema: string;
  readonly supportsPlanHash: boolean;
  readonly supportsDryRun: boolean;
}

export interface ConsoleAppManifest {
  readonly schema: typeof CONSOLE_APP_SCHEMA_ID;
  readonly appSlug: string;
  readonly displayName: string;
  readonly category: ConsoleAppCategory;
  readonly tier: ConsoleAppTier;
  readonly launcherOrder?: number | undefined;
  readonly storeScope: ConsoleStoreScope;
  readonly surfaces: ConsoleAppSurfaces;
  readonly auth: ConsoleAppAuthContract;
  readonly config?: ConsoleAppConfigContract | undefined;
  readonly deepLinks?: Readonly<Record<string, string>> | undefined;
  readonly pairedApps?: readonly string[] | undefined;
}

export interface ConsoleAppValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type ConsoleAppValidationResult =
  | { readonly ok: true; readonly manifest: ConsoleAppManifest }
  | { readonly ok: false; readonly issues: readonly ConsoleAppValidationIssue[] };

export interface ValidateManifestOptions {
  readonly allowLoopbackHttp?: boolean | undefined;
}

const CATEGORY_SET = new Set<string>(CONSOLE_APP_CATEGORIES);
const STORE_SCOPE_SET = new Set<string>(CONSOLE_STORE_SCOPES);
const ACTOR_KIND_SET = new Set<string>(CONSOLE_ACTOR_KINDS);
const ORG_ROLE_SET = new Set<string>(CONSOLE_ORG_ROLES);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function rejectExtraKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  issues: ConsoleAppValidationIssue[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      issues.push({
        path: prefix ? `${prefix}.${key}` : key,
        message: `Unexpected field "${key}".`,
      });
    }
  }
}

function validateDeepLinkTemplate(
  value: unknown,
  path: string,
  issues: ConsoleAppValidationIssue[],
): string | null {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 160 ||
    !value.startsWith("/") ||
    value.includes("//") ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("\\") ||
    value.includes("%") ||
    hasControlChar(value) ||
    (value.length > 1 && value.endsWith("/"))
  ) {
    issues.push({
      path,
      message:
        "Deep link template must be a clean root-relative path with optional {param} segments (e.g. /admin/money).",
    });
    return null;
  }
  if (value === "/") return value;
  const segments = value.slice(1).split("/");
  const seenParams = new Set<string>();
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      issues.push({ path, message: "Deep link template cannot contain dot-segments." });
      return null;
    }
    const paramMatch = DEEP_LINK_PARAM_SEG_RE.exec(seg);
    if (paramMatch) {
      const paramName = paramMatch[1]!;
      if (RESERVED_PROTO_KEYS.has(paramName)) {
        issues.push({ path, message: `Reserved deep link parameter name "{${paramName}}".` });
        return null;
      }
      if (seenParams.has(paramName)) {
        issues.push({ path, message: `Duplicate deep link parameter "{${paramName}}".` });
        return null;
      }
      seenParams.add(paramName);
      continue;
    }
    if (!DEEP_LINK_STATIC_SEG_RE.test(seg)) {
      issues.push({
        path,
        message: `Invalid deep link path segment "${seg}".`,
      });
      return null;
    }
  }
  return value;
}

function validateRoutePath(
  value: unknown,
  path: string,
  issues: ConsoleAppValidationIssue[],
): string {
  if (
    typeof value !== "string" ||
    !ROUTE_PATH_RE.test(value) ||
    value.includes("//") ||
    (value.length > 1 && value.endsWith("/")) ||
    value.split("/").some((s) => s === "." || s === "..")
  ) {
    issues.push({
      path,
      message: "Must be a clean root-relative URL path without trailing slash (e.g. /readyz).",
    });
    return "";
  }
  return value;
}

function normalizeEndpoint(
  value: unknown,
  path: string,
  allowLoopbackHttp: boolean,
  issues: ConsoleAppValidationIssue[],
): string {
  if (typeof value !== "string") {
    issues.push({ path, message: "Must be a canonical HTTPS URL string." });
    return "";
  }
  const parsed = parseStrictCanonicalHttpsUrl(value, { maxLength: 512, allowLoopbackHttp });
  if (!parsed) {
    issues.push({
      path,
      message:
        "Must be a canonical public HTTPS URL without query, fragment, userinfo, or dot-segments.",
    });
    return "";
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  return trimmedPath ? `${parsed.origin}${trimmedPath}` : parsed.origin;
}

/**
 * Validates a static `archway.console-app.v1` app descriptor fail-closed with zero unknown fields
 * and zero store-runtime metadata or raw secret leakage.
 */
export function validateConsoleAppManifest(
  input: unknown,
  options: ValidateManifestOptions = {},
): ConsoleAppValidationResult {
  const issues: ConsoleAppValidationIssue[] = [];
  if (!isPlainRecord(input)) {
    return { ok: false, issues: [{ path: "", message: "Manifest must be a JSON object." }] };
  }
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  rejectExtraKeys(
    input,
    new Set([
      "schema",
      "appSlug",
      "displayName",
      "category",
      "tier",
      "launcherOrder",
      "storeScope",
      "surfaces",
      "auth",
      "config",
      "deepLinks",
      "pairedApps",
    ]),
    "",
    issues,
  );

  if (input["schema"] !== CONSOLE_APP_SCHEMA_ID) {
    issues.push({ path: "schema", message: `schema must equal "${CONSOLE_APP_SCHEMA_ID}".` });
  }

  const appSlug = typeof input["appSlug"] === "string" ? input["appSlug"] : "";
  if (!APP_SLUG_RE.test(appSlug)) {
    issues.push({
      path: "appSlug",
      message: "appSlug must match /^[a-z][a-z0-9_-]{1,63}$/.",
    });
  }

  const rawDisplayName =
    typeof input["displayName"] === "string" ? input["displayName"].trim() : "";
  if (rawDisplayName.length < 1 || rawDisplayName.length > 80 || hasControlChar(rawDisplayName)) {
    issues.push({
      path: "displayName",
      message: "displayName must be 1 to 80 printable characters.",
    });
  }

  const category = typeof input["category"] === "string" ? input["category"] : "";
  if (!CATEGORY_SET.has(category)) {
    issues.push({
      path: "category",
      message: `category must be one of: ${CONSOLE_APP_CATEGORIES.join(", ")}.`,
    });
  }

  const tier = input["tier"];
  if (tier !== 1 && tier !== 2 && tier !== 3) {
    issues.push({ path: "tier", message: "tier must be 1, 2, or 3." });
  }

  let launcherOrder: number | undefined;
  if (input["launcherOrder"] !== undefined) {
    const rawOrder = input["launcherOrder"];
    if (
      typeof rawOrder !== "number" ||
      !Number.isSafeInteger(rawOrder) ||
      rawOrder < 0 ||
      rawOrder > 999
    ) {
      issues.push({
        path: "launcherOrder",
        message: "launcherOrder must be an integer between 0 and 999.",
      });
    } else {
      launcherOrder = rawOrder === 0 ? 0 : rawOrder;
    }
  }

  const storeScope = typeof input["storeScope"] === "string" ? input["storeScope"] : "";
  if (!STORE_SCOPE_SET.has(storeScope)) {
    issues.push({
      path: "storeScope",
      message: `storeScope must be one of: ${CONSOLE_STORE_SCOPES.join(", ")}.`,
    });
  }

  let surfaces: ConsoleAppSurfaces | undefined;
  const rawSurfaces = input["surfaces"];
  if (!isPlainRecord(rawSurfaces)) {
    issues.push({ path: "surfaces", message: "surfaces must be an object." });
  } else {
    rejectExtraKeys(
      rawSurfaces,
      new Set(["studioUrl", "apiBaseUrl", "healthPath", "readyPath", "configBasePath", "mcpPath"]),
      "surfaces",
      issues,
    );
    const studioUrl = normalizeEndpoint(
      rawSurfaces["studioUrl"],
      "surfaces.studioUrl",
      allowLoopbackHttp,
      issues,
    );
    const apiBaseUrl = normalizeEndpoint(
      rawSurfaces["apiBaseUrl"],
      "surfaces.apiBaseUrl",
      allowLoopbackHttp,
      issues,
    );
    const healthPath = validateRoutePath(rawSurfaces["healthPath"], "surfaces.healthPath", issues);
    const readyPath = validateRoutePath(rawSurfaces["readyPath"], "surfaces.readyPath", issues);
    const configBasePath =
      rawSurfaces["configBasePath"] !== undefined
        ? validateRoutePath(rawSurfaces["configBasePath"], "surfaces.configBasePath", issues)
        : undefined;
    const mcpPath =
      rawSurfaces["mcpPath"] !== undefined
        ? validateRoutePath(rawSurfaces["mcpPath"], "surfaces.mcpPath", issues)
        : undefined;
    surfaces = Object.freeze({
      studioUrl,
      apiBaseUrl,
      healthPath,
      readyPath,
      ...(configBasePath !== undefined ? { configBasePath } : {}),
      ...(mcpPath !== undefined ? { mcpPath } : {}),
    });
  }

  let auth: ConsoleAppAuthContract | undefined;
  const rawAuth = input["auth"];
  if (!isPlainRecord(rawAuth)) {
    issues.push({ path: "auth", message: "auth must be an object." });
  } else {
    rejectExtraKeys(
      rawAuth,
      new Set(["mode", "actorKinds", "allowedRoles", "roleMap"]),
      "auth",
      issues,
    );
    if (rawAuth["mode"] !== "oidc_jwt_v1") {
      issues.push({ path: "auth.mode", message: 'auth.mode must equal "oidc_jwt_v1".' });
    }
    const actorKinds: ConsoleActorKind[] = [];
    if (!Array.isArray(rawAuth["actorKinds"]) || rawAuth["actorKinds"].length === 0) {
      issues.push({
        path: "auth.actorKinds",
        message: "auth.actorKinds must be a non-empty array.",
      });
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < rawAuth["actorKinds"].length; i += 1) {
        const entry = rawAuth["actorKinds"][i];
        if (typeof entry !== "string" || !ACTOR_KIND_SET.has(entry)) {
          issues.push({
            path: `auth.actorKinds[${i}]`,
            message: 'actorKind must be "person" or "agent".',
          });
        } else if (!seen.has(entry)) {
          seen.add(entry);
          actorKinds.push(entry as ConsoleActorKind);
        }
      }
    }

    const allowedRoles: ConsoleOrgRole[] = [];
    if (!Array.isArray(rawAuth["allowedRoles"]) || rawAuth["allowedRoles"].length === 0) {
      issues.push({
        path: "auth.allowedRoles",
        message: "auth.allowedRoles must be a non-empty array.",
      });
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < rawAuth["allowedRoles"].length; i += 1) {
        const entry = rawAuth["allowedRoles"][i];
        if (typeof entry !== "string" || !ORG_ROLE_SET.has(entry)) {
          issues.push({
            path: `auth.allowedRoles[${i}]`,
            message: `allowedRole must be one of: ${CONSOLE_ORG_ROLES.join(", ")}.`,
          });
        } else if (!seen.has(entry)) {
          seen.add(entry);
          allowedRoles.push(entry as ConsoleOrgRole);
        }
      }
    }

    let roleMap: Partial<Record<ConsoleOrgRole, string>> | undefined;
    if (rawAuth["roleMap"] !== undefined) {
      if (!isPlainRecord(rawAuth["roleMap"])) {
        issues.push({ path: "auth.roleMap", message: "auth.roleMap must be an object." });
      } else {
        roleMap = {};
        const allowedSet = new Set<string>(allowedRoles);
        for (const [k, v] of Object.entries(rawAuth["roleMap"])) {
          if (!ORG_ROLE_SET.has(k)) {
            issues.push({ path: `auth.roleMap.${k}`, message: `Unknown Console role "${k}".` });
            continue;
          }
          if (!allowedSet.has(k)) {
            issues.push({
              path: `auth.roleMap.${k}`,
              message: `Role "${k}" in roleMap is not listed in auth.allowedRoles.`,
            });
            continue;
          }
          if (typeof v !== "string" || !LOCAL_ROLE_RE.test(v)) {
            issues.push({
              path: `auth.roleMap.${k}`,
              message: "Mapped local role must match /^[a-z][a-z0-9_:-]{0,63}$/.",
            });
            continue;
          }
          roleMap[k as ConsoleOrgRole] = v;
        }
        for (const role of allowedRoles) {
          if (!Object.prototype.hasOwnProperty.call(roleMap, role)) {
            issues.push({
              path: `auth.roleMap.${role}`,
              message: `Missing roleMap entry for allowed role "${role}".`,
            });
          }
        }
      }
    }

    auth = Object.freeze({
      mode: "oidc_jwt_v1" as const,
      actorKinds: Object.freeze(actorKinds),
      allowedRoles: Object.freeze(allowedRoles),
      ...(roleMap !== undefined ? { roleMap: Object.freeze(roleMap) } : {}),
    });
  }

  let config: ConsoleAppConfigContract | undefined;
  if (input["config"] !== undefined) {
    const rawConfig = input["config"];
    if (!isPlainRecord(rawConfig)) {
      issues.push({ path: "config", message: "config must be an object." });
    } else {
      rejectExtraKeys(
        rawConfig,
        new Set(["schema", "supportsPlanHash", "supportsDryRun"]),
        "config",
        issues,
      );
      const schema = typeof rawConfig["schema"] === "string" ? rawConfig["schema"] : "";
      if (!CONFIG_SCHEMA_RE.test(schema)) {
        issues.push({
          path: "config.schema",
          message: "config.schema must match archway.<app>.config.v<N>.",
        });
      }
      if (typeof rawConfig["supportsPlanHash"] !== "boolean") {
        issues.push({
          path: "config.supportsPlanHash",
          message: "supportsPlanHash must be boolean.",
        });
      }
      if (typeof rawConfig["supportsDryRun"] !== "boolean") {
        issues.push({ path: "config.supportsDryRun", message: "supportsDryRun must be boolean." });
      }
      if (surfaces && !surfaces.configBasePath) {
        issues.push({
          path: "surfaces.configBasePath",
          message: "surfaces.configBasePath is required when config is declared.",
        });
      }
      config = Object.freeze({
        schema,
        supportsPlanHash: rawConfig["supportsPlanHash"] === true,
        supportsDryRun: rawConfig["supportsDryRun"] === true,
      });
    }
  } else {
    if (tier === 2) {
      issues.push({
        path: "config",
        message: "config contract is required for tier 2 manifests.",
      });
    }
    if (surfaces?.configBasePath !== undefined) {
      issues.push({
        path: "config",
        message: "config contract is required when surfaces.configBasePath is declared.",
      });
    }
  }

  let deepLinks: Readonly<Record<string, string>> | undefined;
  if (input["deepLinks"] !== undefined) {
    const rawLinks = input["deepLinks"];
    if (!isPlainRecord(rawLinks)) {
      issues.push({ path: "deepLinks", message: "deepLinks must be an object." });
    } else {
      const entries = Object.entries(rawLinks);
      if (entries.length > 32) {
        issues.push({ path: "deepLinks", message: "deepLinks cannot exceed 32 entries." });
      } else {
        const out: Record<string, string> = {};
        for (const [k, v] of entries) {
          if (!DEEP_LINK_KEY_RE.test(k) || RESERVED_PROTO_KEYS.has(k)) {
            issues.push({
              path: `deepLinks.${k}`,
              message: "Deep link key must match /^[a-z][a-z0-9_-]{0,47}$/ and cannot be reserved.",
            });
            continue;
          }
          const validatedTemplate = validateDeepLinkTemplate(v, `deepLinks.${k}`, issues);
          if (validatedTemplate !== null) {
            out[k] = validatedTemplate;
          }
        }
        deepLinks = Object.freeze(out);
      }
    }
  }

  let pairedApps: readonly string[] | undefined;
  if (input["pairedApps"] !== undefined) {
    if (!Array.isArray(input["pairedApps"]) || input["pairedApps"].length > 16) {
      issues.push({
        path: "pairedApps",
        message: "pairedApps must be an array of up to 16 slugs.",
      });
    } else {
      const seen = new Set<string>();
      const out: string[] = [];
      for (let i = 0; i < input["pairedApps"].length; i += 1) {
        const entry = input["pairedApps"][i];
        if (typeof entry !== "string" || !APP_SLUG_RE.test(entry)) {
          issues.push({ path: `pairedApps[${i}]`, message: "Invalid paired app slug." });
        } else if (entry === appSlug) {
          issues.push({
            path: `pairedApps[${i}]`,
            message: "An app cannot list itself in pairedApps.",
          });
        } else if (!seen.has(entry)) {
          seen.add(entry);
          out.push(entry);
        }
      }
      pairedApps = Object.freeze(out);
    }
  }

  if (containsRawSecretValue(input)) {
    issues.push({
      path: "",
      message: "Manifest must not contain raw secrets or credentials.",
    });
  }

  if (issues.length > 0 || !surfaces || !auth) {
    return { ok: false, issues: Object.freeze(issues) };
  }

  return {
    ok: true,
    manifest: Object.freeze({
      schema: CONSOLE_APP_SCHEMA_ID,
      appSlug,
      displayName: rawDisplayName,
      category: category as ConsoleAppCategory,
      tier: tier as ConsoleAppTier,
      ...(launcherOrder !== undefined ? { launcherOrder } : {}),
      storeScope: storeScope as ConsoleStoreScope,
      surfaces,
      auth,
      ...(config !== undefined ? { config } : {}),
      ...(deepLinks !== undefined ? { deepLinks } : {}),
      ...(pairedApps !== undefined ? { pairedApps } : {}),
    }),
  };
}

export interface PinnedAppRegistry {
  readonly list: () => readonly ConsoleAppManifest[];
  readonly getBySlug: (slug: string) => ConsoleAppManifest | undefined;
  readonly getByAudience: (apiBaseUrl: string) => ConsoleAppManifest | undefined;
  readonly hasSlug: (slug: string) => boolean;
}

/**
 * Creates a server-side pinned manifest registry.
 * Validates every manifest and rejects duplicate slugs, studio origins, API base URLs, or
 * cross-app URL overlaps so Archway Console never routes to untrusted or colliding targets.
 */
export function createPinnedAppRegistry(
  rawManifests: readonly unknown[],
  options: ValidateManifestOptions = {},
): PinnedAppRegistry {
  if (rawManifests.length > 64) {
    throw new Error("Pinned app registry cannot exceed 64 apps.");
  }
  const bySlug = new Map<string, ConsoleAppManifest>();
  const byApiBase = new Map<string, ConsoleAppManifest>();
  const studioOwnerByUrl = new Map<string, string>();
  const ordered: ConsoleAppManifest[] = [];

  for (let i = 0; i < rawManifests.length; i += 1) {
    const validated = validateConsoleAppManifest(rawManifests[i], options);
    if (!validated.ok) {
      const first = validated.issues[0];
      throw new Error(
        `Invalid console-app manifest at index ${i} (${first?.path ?? ""}): ${first?.message ?? "invalid"}`,
      );
    }
    const manifest = validated.manifest;
    if (bySlug.has(manifest.appSlug)) {
      throw new Error(`Duplicate console-app slug: ${manifest.appSlug}`);
    }
    if (byApiBase.has(manifest.surfaces.apiBaseUrl)) {
      throw new Error(`Duplicate console-app apiBaseUrl: ${manifest.surfaces.apiBaseUrl}`);
    }
    if (studioOwnerByUrl.has(manifest.surfaces.studioUrl)) {
      throw new Error(`Duplicate console-app studioUrl: ${manifest.surfaces.studioUrl}`);
    }
    const apiCollidesWithOtherStudio = studioOwnerByUrl.get(manifest.surfaces.apiBaseUrl);
    if (apiCollidesWithOtherStudio !== undefined) {
      throw new Error(
        `Cross-app URL collision: apiBaseUrl ${manifest.surfaces.apiBaseUrl} collides with studioUrl of ${apiCollidesWithOtherStudio}`,
      );
    }
    const studioCollidesWithOtherApi = byApiBase.get(manifest.surfaces.studioUrl);
    if (studioCollidesWithOtherApi !== undefined) {
      throw new Error(
        `Cross-app URL collision: studioUrl ${manifest.surfaces.studioUrl} collides with apiBaseUrl of ${studioCollidesWithOtherApi.appSlug}`,
      );
    }
    bySlug.set(manifest.appSlug, manifest);
    byApiBase.set(manifest.surfaces.apiBaseUrl, manifest);
    studioOwnerByUrl.set(manifest.surfaces.studioUrl, manifest.appSlug);
    ordered.push(manifest);
  }

  const orderedSorted = [...ordered].sort((a, b) => {
    const orderA = a.launcherOrder ?? 500;
    const orderB = b.launcherOrder ?? 500;
    if (orderA !== orderB) return orderA - orderB;
    return a.appSlug < b.appSlug ? -1 : a.appSlug > b.appSlug ? 1 : 0;
  });
  const frozenList = Object.freeze(orderedSorted);
  return Object.freeze({
    list: () => frozenList,
    getBySlug: (slug: string) => bySlug.get(slug),
    getByAudience: (apiBaseUrl: string) => {
      if (typeof apiBaseUrl !== "string") return undefined;
      const normalized = apiBaseUrl.endsWith("/") ? apiBaseUrl.slice(0, -1) : apiBaseUrl;
      if (normalized.endsWith("/")) return undefined;
      return byApiBase.get(normalized);
    },
    hasSlug: (slug: string) => bySlug.has(slug),
  });
}

/**
 * Resolves a declared manifest `deepLinks` entry into a canonical, traversal-safe Studio URL.
 * Rejects unknown link keys, missing or extraneous template parameters, dot-segments, and
 * unsafe parameter characters fail-closed.
 */
export function resolveAppDeepLink(
  manifest: ConsoleAppManifest,
  linkKey: string,
  params: Readonly<Record<string, string>> = {},
  options: ValidateManifestOptions = {},
): string {
  if (!isPlainRecord(manifest)) {
    throw new Error("Manifest must be a plain object.");
  }
  if (!isPlainRecord(params)) {
    throw new Error("Deep link params must be a plain object.");
  }
  const slug = typeof manifest.appSlug === "string" ? manifest.appSlug : "unknown";
  const links = manifest.deepLinks;
  if (
    typeof linkKey !== "string" ||
    !DEEP_LINK_KEY_RE.test(linkKey) ||
    RESERVED_PROTO_KEYS.has(linkKey) ||
    !isPlainRecord(links) ||
    !Object.prototype.hasOwnProperty.call(links, linkKey)
  ) {
    throw new Error(`Unknown deep link "${linkKey}" for app "${slug}".`);
  }
  const template = links[linkKey];
  const templateIssues: ConsoleAppValidationIssue[] = [];
  if (validateDeepLinkTemplate(template, "deepLink", templateIssues) === null || !template) {
    throw new Error(`Invalid deep link template for "${linkKey}".`);
  }
  const rawStudioUrl = isPlainRecord(manifest.surfaces)
    ? manifest.surfaces["studioUrl"]
    : undefined;
  const parsedStudio =
    typeof rawStudioUrl === "string"
      ? parseStrictCanonicalHttpsUrl(rawStudioUrl, {
          maxLength: 512,
          allowLoopbackHttp: options.allowLoopbackHttp === true,
        })
      : null;
  if (!parsedStudio) {
    throw new Error(`Invalid studioUrl on manifest "${slug}".`);
  }
  const trimmedStudioPath = parsedStudio.pathname.replace(/\/+$/, "");
  const studioBase = trimmedStudioPath
    ? `${parsedStudio.origin}${trimmedStudioPath}`
    : parsedStudio.origin;
  if (template === "/") {
    if (Object.keys(params).length > 0) {
      throw new Error(`Unexpected deep link parameters for "${linkKey}".`);
    }
    return studioBase;
  }
  const requiredParams = new Set<string>();
  const resolvedSegments: string[] = [];
  for (const seg of template.slice(1).split("/")) {
    const paramMatch = DEEP_LINK_PARAM_SEG_RE.exec(seg);
    if (!paramMatch) {
      resolvedSegments.push(seg);
      continue;
    }
    const name = paramMatch[1]!;
    requiredParams.add(name);
    if (!Object.prototype.hasOwnProperty.call(params, name)) {
      throw new Error(`Missing deep link parameter "${name}" for "${linkKey}".`);
    }
    const val = params[name];
    if (
      typeof val !== "string" ||
      !DEEP_LINK_PARAM_VAL_RE.test(val) ||
      val === "." ||
      val === ".."
    ) {
      throw new Error(`Invalid deep link parameter value for "${name}".`);
    }
    resolvedSegments.push(encodeURIComponent(val));
  }
  for (const provided of Object.keys(params)) {
    if (!requiredParams.has(provided)) {
      throw new Error(`Unexpected deep link parameter "${provided}" for "${linkKey}".`);
    }
  }
  return `${studioBase}/${resolvedSegments.join("/")}`;
}

/**
 * Formats an explicit multi-store OAuth scope (`store:<store_id>`) per the Console Plug-In
 * Standard, canonicalizing UUID store IDs to lowercase.
 */
export function buildStoreScope(storeId: string): string {
  if (typeof storeId !== "string" || !STORE_SCOPE_ID_RE.test(storeId)) {
    throw new Error("Invalid storeId for store scope.");
  }
  const canonical = normalizeUuidLower(storeId) ?? storeId;
  return `${STORE_SCOPE_PREFIX}${canonical}`;
}

/**
 * Parses an explicit `store:<store_id>` scope token, canonicalizing UUID store IDs to lowercase
 * and returning `null` for non-store or invalid tokens.
 */
export function parseStoreScope(scopeToken: string): string | null {
  if (typeof scopeToken !== "string" || !scopeToken.startsWith(STORE_SCOPE_PREFIX)) return null;
  const storeId = scopeToken.slice(STORE_SCOPE_PREFIX.length);
  if (!STORE_SCOPE_ID_RE.test(storeId)) return null;
  return normalizeUuidLower(storeId) ?? storeId;
}
