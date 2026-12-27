"use client";

import {
  Children,
  Fragment,
  isValidElement,
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { AlertTriangle, Info, RefreshCw } from "lucide-react";
import { AppFrame, type FrameNavItem, type FrameStoreControl } from "@archwayai/ui/frame";
import type { ArchwayShellLinkProps } from "@archwayai/ui/shell";
import type { ArchwayMode } from "@archwayai/ui/tokens";
import { Badge, Button } from "@archwayai/ui/ui";
import { useConsoleFrame } from "../lib/console-frame.ts";
import { formatCount } from "../lib/format.ts";
import type { ClientOidcConfig } from "../lib/oidc-session.ts";
import {
  resolveAccountDisplayName,
  resolveActiveStoreDisplay,
  resolveShadowBadge,
} from "../lib/shell-chrome.ts";
import { StudioProvider, useStudio } from "./StudioProvider.tsx";

const StudioCommandPalette = dynamic(
  () => import("./StudioCommandPalette.tsx").then((m) => m.StudioCommandPalette),
  { ssr: false },
);

const THEME_STORAGE_KEY = "archway_connections_theme";

function formatFrameLinkChildren(children: ReactNode): ReactNode {
  return Children.map(children, (child) => {
    if (!isValidElement(child) || typeof child.type !== "function") return child;
    const props = child.props as Record<string, unknown>;
    if (
      typeof props["value"] === "number" &&
      Number.isFinite(props["value"]) &&
      props["value"] > 0 &&
      !("href" in props) &&
      !("name" in props) &&
      !("slug" in props) &&
      !("kind" in props)
    ) {
      const formatted = formatCount(props["value"]);
      const atLeast = props["atLeast"] === true;
      return (
        <span className="aui-frame-count">
          {atLeast ? (
            <>
              <span aria-hidden="true">{formatted}+</span>
              <span className="aui-frame-sr">at least {formatted}</span>
            </>
          ) : (
            formatted
          )}
        </span>
      );
    }
    return child;
  });
}

function FrameLink({ href, children, ...rest }: ArchwayShellLinkProps) {
  const formattedChildren = formatFrameLinkChildren(children);
  if (!href.startsWith("/")) {
    return (
      <a {...rest} href={href}>
        {formattedChildren}
      </a>
    );
  }
  return (
    <Link {...(rest as Omit<ComponentProps<typeof Link>, "href">)} href={href}>
      {formattedChildren}
    </Link>
  );
}

function resolveActiveNavId(pathname: string): string {
  if (pathname.startsWith("/sources")) return "sources";
  if (pathname.startsWith("/debugger")) return "debugger";
  if (pathname.startsWith("/destinations")) return "destinations";
  if (pathname.startsWith("/migration")) return "migration";
  if (pathname.startsWith("/profiles")) return "profiles";
  if (pathname.startsWith("/schemas")) return "schemas";
  if (pathname.startsWith("/audiences")) return "audiences";
  if (pathname.startsWith("/objects")) return "objects";
  if (pathname.startsWith("/suppressions")) return "suppressions";
  if (pathname.startsWith("/metrics")) return "metrics";
  if (pathname.startsWith("/syncs")) return "syncs";
  if (pathname.startsWith("/settings")) return "settings";
  return "overview";
}

function resolveSectionTitle(activeId: string): string {
  switch (activeId) {
    case "sources":
      return "Sources";
    case "debugger":
      return "Live Event Debugger";
    case "destinations":
      return "Destinations";
    case "migration":
      return "Website migration";
    case "profiles":
      return "Profiles & Identity";
    case "schemas":
      return "Schemas & Governance";
    case "audiences":
      return "Audiences & Journeys";
    case "objects":
      return "Custom objects";
    case "suppressions":
      return "Suppressions";
    case "metrics":
      return "Metrics";
    case "syncs":
      return "Warehouse syncs";
    case "settings":
      return "Settings";
    default:
      return "Overview";
  }
}

export function StudioShell({
  children,
  oidcConfig,
}: {
  readonly children: ReactNode;
  readonly oidcConfig?: ClientOidcConfig | null | undefined;
}) {
  const pathname = usePathname() ?? "/";
  if (pathname === "/auth/callback" || pathname === "/auth/store") {
    return <main>{children}</main>;
  }
  return (
    <StudioProvider oidcConfig={oidcConfig}>
      <StudioWorkspaceFrame pathname={pathname}>{children}</StudioWorkspaceFrame>
    </StudioProvider>
  );
}

function StudioWorkspaceFrame({
  children,
  pathname,
}: {
  readonly children: ReactNode;
  readonly pathname: string;
}) {
  const [colorMode, setColorMode] = useState<ArchwayMode>("light");
  const [searchOpen, setSearchOpen] = useState(false);
  const [signInBusy, setSignInBusy] = useState(false);
  const [signInLocalError, setSignInLocalError] = useState<string | null>(null);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (stored === "dark" || stored === "light") {
        setColorMode(stored);
        document.documentElement.setAttribute("data-ds-mode", stored);
        return;
      }
    } catch {
      // Ignore storage access errors in restricted browsing contexts.
    }
    if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
      setColorMode("dark");
      document.documentElement.setAttribute("data-ds-mode", "dark");
    }
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-ds-mode", colorMode);
  }, [colorMode]);

  const {
    authStatus,
    authReason,
    authError,
    launchStoreId,
    consoleSession,
    activeWorkspaceId,
    canUseDefaultWorkspace,
    selectWorkspaceId,
    overview,
    overviewError,
    refreshOverview,
    signInWithConsole,
    signOutConsole,
  } = useStudio();

  const workspaceReady = authStatus === "authenticated" && activeWorkspaceId !== null;
  useEffect(() => {
    if (!workspaceReady) {
      setSearchOpen(false);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [workspaceReady]);

  const consoleFrame = useConsoleFrame(consoleSession?.expiresAt ?? null);
  const activeId = resolveActiveNavId(pathname);
  const sectionTitle = resolveSectionTitle(activeId);

  const navItems: readonly FrameNavItem[] = useMemo(() => {
    const sourcesCount =
      overview && overview.counts.sources_active > 0 ? overview.counts.sources_active : undefined;
    const dlqCount =
      overview && overview.counts.deliveries_dead_total > 0
        ? overview.counts.deliveries_dead_total
        : undefined;
    return [
      { id: "overview", label: "Overview", href: "/", icon: "home" },
      {
        id: "sources",
        label: "Sources",
        href: "/sources",
        icon: "inbox",
        ...(sourcesCount !== undefined ? { count: sourcesCount } : {}),
      },
      { id: "debugger", label: "Debugger", href: "/debugger", icon: "flow" },
      {
        id: "destinations",
        label: "Destinations",
        href: "/destinations",
        icon: "route",
        ...(dlqCount !== undefined ? { count: dlqCount } : {}),
      },
      { id: "migration", label: "Website migration", href: "/migration", icon: "flow" },
      { id: "profiles", label: "Profiles", href: "/profiles", icon: "people" },
      { id: "schemas", label: "Schemas", href: "/schemas", icon: "check" },
      { id: "audiences", label: "Audiences", href: "/audiences", icon: "pie" },
      { id: "objects", label: "Objects", href: "/objects", icon: "box" },
      { id: "suppressions", label: "Suppressions", href: "/suppressions", icon: "warning" },
      { id: "metrics", label: "Metrics", href: "/metrics", icon: "trend" },
      { id: "syncs", label: "Warehouse syncs", href: "/syncs", icon: "refresh" },
    ];
  }, [overview]);

  const activeStoreDisplay = resolveActiveStoreDisplay({
    consoleSession,
    consoleFrame,
    workspaceName: overview?.workspace.name,
    workspaceShopDomain: overview?.workspace.shop_domain,
    activeWorkspaceId,
    isRedirecting: authStatus === "redirecting" || authStatus === "hydrating",
    isBlocked: authStatus === "sign_in_required" || authStatus === "unconfigured",
  });

  const accountDisplayName = resolveAccountDisplayName(consoleSession, consoleFrame);
  const shadowBadge = resolveShadowBadge(overview?.dry_run_mode);

  const toggleColorMode = () => {
    setColorMode((prev) => {
      const next = prev === "light" ? "dark" : "light";
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Ignore storage write errors in restricted browsing contexts.
      }
      return next;
    });
  };

  async function handleStartSignIn(storeId?: string) {
    setSignInLocalError(null);
    setSignInBusy(true);
    try {
      await signInWithConsole(storeId);
    } catch (err) {
      setSignInLocalError(
        err instanceof Error ? err.message : "Could not start Archway Console sign-in.",
      );
      setSignInBusy(false);
    }
  }

  const storeControl: FrameStoreControl | undefined =
    workspaceReady
      ? {
          kind: "fixed",
          name: activeStoreDisplay.name,
          host: activeStoreDisplay.host,
        }
      : undefined;

  const isLoadingShell = authStatus === "hydrating" || authStatus === "redirecting" ||
    (authStatus === "authenticated" && !workspaceReady && !overviewError);

  return (
    <>
      <AppFrame
        appSlug="connections"
        appName="Connections"
        console={consoleFrame}
        title={sectionTitle}
        nav={{
          kind: "menu",
          currentId: activeId,
          groups: [{ items: navItems }],
          settings: {
            id: "settings",
            label: "Settings",
            href: "/settings",
            icon: "gear",
          },
        }}
        {...(storeControl ? { store: storeControl } : {})}
        {...(workspaceReady ? { search: {
          label: "Search",
          shortcut: "⌘K",
          onOpen: () => setSearchOpen(true),
        } } : {})}
        account={{
          name: accountDisplayName,
          items: [
            {
              label: colorMode === "light" ? "Use dark mode" : "Use light mode",
              onSelect: toggleColorMode,
            },
            ...(authStatus === "authenticated"
              ? [
                  {
                    label: "Refresh workspace",
                    onSelect: () => void refreshOverview(),
                  },
                  {
                    label: "Sign out",
                    onSelect: signOutConsole,
                  },
                ]
              : []),
          ],
        }}
        LinkComponent={FrameLink}
        mode={colorMode}
      >
        {/* Lists, tables and split views use the full page. Settings are forms, so their lines stay short. */}
        <div className={`flex w-full min-w-0 flex-col gap-6 ${activeId === "settings" ? "max-w-6xl" : ""}`}>
          {authStatus === "authenticated" && shadowBadge ? (
            <div
              role="status"
              aria-label="Shadow dry-run mode"
              className="flex flex-wrap items-center gap-2.5 rounded-ds-md border border-ds-line bg-ds-subtle px-3.5 py-2 text-xs"
            >
              <Badge tone={shadowBadge.tone} className="shrink-0 whitespace-nowrap">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-ds-warning" />
                <span>{shadowBadge.label}</span>
              </Badge>
              <span className="text-ds-muted">{shadowBadge.description}</span>
            </div>
          ) : null}

          {authStatus === "authenticated" && overviewError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-ds-md border border-ds-danger/40 bg-ds-danger-soft px-4 py-2.5 text-xs text-ds-danger"
            >
              <div className="flex items-center gap-2">
                <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
                <span>{overviewError}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" size="sm" onClick={() => void refreshOverview()} className="gap-1.5">
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>Retry</span>
                </Button>
                {canUseDefaultWorkspace && (
                  <Button variant="secondary" size="sm" onClick={() => selectWorkspaceId(null)}>
                    Use default workspace
                  </Button>
                )}
              </div>
            </div>
          ) : null}

          {isLoadingShell ? (
            <div
              role="status"
              aria-live="polite"
              aria-label="Connecting to Archway Console"
              className="space-y-4"
            >
              <div className="flex items-center gap-2 rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-2.5 text-sm text-ds-muted">
                <Info className="size-4 shrink-0 text-ds-accent" aria-hidden="true" />
                <span>
                  {authStatus === "redirecting"
                    ? "Connecting to Archway Console…"
                    : "Loading Connections Studio…"}
                </span>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                {[0, 1, 2, 3].map((idx) => (
                  <div
                    key={idx}
                    aria-hidden="true"
                    className="space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4"
                  >
                    <div className="h-3 w-24 rounded bg-ds-surface-strong" />
                    <div className="h-7 w-28 rounded bg-ds-surface-strong" />
                  </div>
                ))}
                <div
                  aria-hidden="true"
                  className="col-span-full h-48 rounded-ds-md border border-ds-line bg-ds-card"
                />
              </div>
            </div>
          ) : authStatus === "unconfigured" ? (
            <div
              role="alert"
              className="flex flex-col gap-3 rounded-ds-md border border-ds-line bg-ds-card p-6"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle
                  className="mt-0.5 size-4 shrink-0 text-ds-warning"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-ds-foreground">
                    Console sign-in is not configured for this environment
                  </p>
                  <p className="text-xs text-ds-muted">
                    Configure <span className="aui-mono">CONSOLE_OIDC_ISSUER</span>,{" "}
                    <span className="aui-mono">CONSOLE_OIDC_CLIENT_ID</span>, and{" "}
                    <span className="aui-mono">CONSOLE_OIDC_AUDIENCE</span> to enable Archway
                    Console authentication for Connections Studio.
                  </p>
                </div>
              </div>
            </div>
          ) : authStatus === "sign_in_required" ? (
            <div className="mx-auto flex w-full max-w-lg flex-col gap-4 rounded-ds-lg border border-ds-line bg-ds-card p-6">
              <div className="space-y-1.5">
                <h2 className="text-base font-semibold tracking-tight text-ds-foreground">
                  {authReason === "signed_out"
                    ? "You are signed out of Archway Connections"
                    : "Sign in with Archway Console"}
                </h2>
                <p className="text-xs leading-relaxed text-ds-muted">
                  {authReason === "signed_out"
                    ? "Your Connections Studio session has ended. Sign in with Archway Console whenever you are ready to inspect your event pipelines and identity graph."
                    : "Verify your Archway Console session to access live event debugging, delivery queues, profiles, and governance controls."}
                </p>
              </div>
              {signInLocalError || authError ? (
                <p role="alert" className="text-xs font-medium text-ds-danger">
                  {signInLocalError ?? authError}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={signInBusy}
                  onClick={() => void handleStartSignIn(launchStoreId ?? undefined)}
                >
                  {signInBusy ? "Opening Console…" : "Sign in with Archway Console"}
                </Button>
              </div>
            </div>
          ) : workspaceReady ? (
            <Fragment key={activeWorkspaceId}>{children}</Fragment>
          ) : null}
        </div>
      </AppFrame>

      {workspaceReady && searchOpen ? (
        <StudioCommandPalette open={searchOpen} onOpenChange={setSearchOpen} />
      ) : null}
    </>
  );
}
