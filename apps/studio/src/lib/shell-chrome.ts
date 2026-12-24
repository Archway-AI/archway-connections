import type { ConsoleFrameState } from "./console-frame.ts";
import { asOidcRecord, extractOidcDisplayName, oidcDisplayString } from "./oidc-session.ts";

export interface ShellConsoleSession {
  readonly claims: {
    readonly sub: string | null;
    readonly orgId: string | null;
    readonly email: string | null;
    readonly name?: string | null | undefined;
  };
  readonly storeId: string | null;
  readonly tenantId: string | null;
}

export interface ActiveStoreDisplay {
  readonly name: string;
  readonly host: "archway" | "shopify";
}

export interface ShadowBadgeView {
  readonly label: "Shadow";
  readonly tone: "warn";
  readonly description: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isFriendlyLabel(value: string | null | undefined): value is string {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 && !UUID_RE.test(trimmed);
}

/**
 * Computes two-character initials matching `@archwayai/ui` `AppFrame` account avatar display
 * (e.g. "Maya Wu" -> "MW").
 */
export function computeAccountInitials(displayName: string): string {
  const cleaned = displayName.trim();
  if (!cleaned) return "SO";
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = parts[0]?.[0] ?? "";
    const last = parts[parts.length - 1]?.[0] ?? "";
    return `${first}${last}`.toUpperCase();
  }
  const emailLocal = cleaned.split("@")[0] ?? cleaned;
  const emailParts = emailLocal.split(/[._-]+/).filter(Boolean);
  if (emailParts.length >= 2) {
    return `${emailParts[0]?.[0] ?? ""}${emailParts[emailParts.length - 1]?.[0] ?? ""}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

/**
 * Resolves the operator display name shown in the shell account menu and used by `@archwayai/ui`
 * `AppFrame` to render top-right avatar initials.
 */
export function resolveAccountDisplayName(
  session: ShellConsoleSession | null | undefined,
  consoleFrame?: ConsoleFrameState,
): string {
  const claimName = oidcDisplayString(session?.claims.name);
  if (claimName) return claimName;

  if (consoleFrame && typeof consoleFrame === "object") {
    const frameRecord = consoleFrame as unknown as Record<string, unknown>;
    const frameUser = asOidcRecord(frameRecord["user"] ?? frameRecord["operator"]);
    const frameName = extractOidcDisplayName(frameUser);
    if (frameName) return frameName;
    const frameEmail = oidcDisplayString(frameUser["email"]);
    if (frameEmail) return frameEmail;
  }

  const claimEmail = oidcDisplayString(session?.claims.email);
  if (claimEmail) return claimEmail;

  return "Store operator";
}

/**
 * Resolves the friendly store name and host icon for the shared shell chrome.
 * Prefers `consoleFrame.stores` match, then workspace name / shop domain, and NEVER returns a raw UUID.
 */
export function resolveActiveStoreDisplay(input: {
  readonly consoleSession: ShellConsoleSession | null;
  readonly consoleFrame: ConsoleFrameState;
  readonly workspaceName?: string | null | undefined;
  readonly workspaceShopDomain?: string | null | undefined;
  readonly activeWorkspaceId?: string | null | undefined;
  readonly isRedirecting?: boolean | undefined;
  readonly isBlocked?: boolean | undefined;
}): ActiveStoreDisplay {
  const defaultHost: "archway" | "shopify" =
    input.workspaceShopDomain?.toLowerCase().includes("myshopify.com") ? "shopify" : "archway";

  if (input.consoleSession) {
    const frame = typeof input.consoleFrame === "object" ? input.consoleFrame : null;
    const targetStoreId = (
      input.consoleSession.storeId ??
      input.activeWorkspaceId ??
      input.consoleSession.tenantId ??
      ""
    )
      .trim()
      .toLowerCase();

    if (frame) {
      const matchedStore =
        (targetStoreId
          ? frame.stores.find((store) => store.id.trim().toLowerCase() === targetStoreId)
          : undefined) ?? (frame.stores.length === 1 ? frame.stores[0] : undefined);
      if (matchedStore && isFriendlyLabel(matchedStore.name)) {
        return {
          name: matchedStore.name.trim(),
          host: matchedStore.host === "shopify" ? "shopify" : "archway",
        };
      }
    }

    if (isFriendlyLabel(input.workspaceName)) {
      return { name: input.workspaceName.trim(), host: defaultHost };
    }
    if (isFriendlyLabel(input.workspaceShopDomain)) {
      return { name: input.workspaceShopDomain.trim(), host: "shopify" };
    }
    if (frame && isFriendlyLabel(frame.org.name)) {
      return { name: frame.org.name.trim(), host: defaultHost };
    }
    if (input.consoleFrame === "loading") {
      return { name: "Loading store…", host: defaultHost };
    }
    return { name: "Connected workspace", host: defaultHost };
  }

  if (input.isRedirecting) {
    return { name: "Connecting…", host: defaultHost };
  }
  if (input.isBlocked) {
    return { name: "Console sign-in", host: defaultHost };
  }
  return { name: "Connections", host: defaultHost };
}

export function resolveShadowBadge(dryRunMode: boolean | null | undefined): ShadowBadgeView | null {
  if (dryRunMode !== true) return null;
  return {
    label: "Shadow",
    tone: "warn",
    description: "Shadow dry-run mode is active. Outbound destination deliveries are fenced.",
  };
}
