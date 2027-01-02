"use client";

import { Fragment, useEffect, useState, type ComponentProps, type ReactNode } from "react";

import Link from "next/link";
import { navigateFromSearch } from "./DraftGuard.tsx";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArchwayMark } from "@archwayai/ui/brand";
import { Activity, AlertTriangle, ArrowUpRight, Route, Users } from "lucide-react";
import {
  AppFrame,
  PageActions,
  AppIcon,
  type FrameNavGroup,
  type FrameSearchResult,
  type FrameStoreControl,
} from "@archwayai/ui/frame";
import type { ArchwayShellLinkProps } from "@archwayai/ui/shell";
import type { ArchwayMode } from "@archwayai/ui/tokens";
import { Button, Disclosure, EmptyState } from "@archwayai/ui/ui";
import { useConsoleFrame } from "../lib/console-frame.ts";
import { humanizeSourceName } from "../lib/format.ts";
import { settingsSection, settingsSections } from "../lib/settings-navigation.ts";
import type { ClientOidcConfig } from "../lib/oidc-session.ts";
import {
  resolveAccount,
  resolveActiveStoreDisplay,
  resolveShadowBadge,
} from "../lib/shell-chrome.ts";
import { StudioProvider, useStudio } from "./StudioProvider.tsx";
import { OpeningConnections } from "./OpeningConnections.tsx";
import { LoadingList } from "./LoadingList.tsx";
import { OverviewLoading, OverviewRange } from "./OverviewLoading.tsx";

const THEME_STORAGE_KEY = "archway_connections_theme";
type ThemePreference = ArchwayMode | "auto";

function FrameLink({ href, children, ...rest }: ArchwayShellLinkProps) {
  if (!href.startsWith("/") || href.startsWith("//")) {
    return (
      <a {...rest} href={href}>
        {children}
      </a>
    );
  }
  return (
    <Link {...(rest as Omit<ComponentProps<typeof Link>, "href">)} href={href}>
      {children}
    </Link>
  );
}

const groups: readonly FrameNavGroup[] = [
  {
    items: [
      { id: "overview", label: "Overview", href: "/", icon: "home" },
      { id: "sources", label: "Sources", href: "/sources", icon: "inbox" },
      { id: "destinations", label: "Destinations", href: "/destinations", icon: "arrow" },
    ],
  },
  {
    label: "People",
    items: [
      { id: "profiles", label: "Profiles", href: "/profiles", icon: "people" },
      { id: "audiences", label: "Groups", href: "/audiences", icon: "target" },
      { id: "metrics", label: "Events", href: "/metrics", icon: "star" },
      { id: "suppressions", label: "Do not contact", href: "/suppressions", icon: "lock" },
    ],
  },
  {
    label: "Data",
    items: [
      { id: "objects", label: "Record types", href: "/objects", icon: "grid" },
      { id: "migration", label: "Website migration", href: "/migration", icon: "flow" },
      { id: "syncs", label: "Warehouse syncs", href: "/syncs", icon: "refresh" },
    ],
  },
  {
    label: "Check",
    items: [
      { id: "debugger", label: "Activity", href: "/debugger", icon: "clock" },
      { id: "schemas", label: "Event rules", href: "/schemas", icon: "check" },
    ],
  },
];
const settings = { id: "settings", label: "Connections settings", href: "/settings", icon: "gear" } as const;
const pages = [...groups.flatMap((group) => group.items), settings];

export function StudioShell({
  children,
  oidcConfig,
}: {
  readonly children: ReactNode;
  readonly oidcConfig?: ClientOidcConfig | null | undefined;
}) {
  const [theme, setTheme] = useState<ThemePreference>("auto");
  const [prefersDark, setPrefersDark] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    const pointer = () => { root.dataset.studioInput = "pointer"; };
    const keyboard = () => { delete root.dataset.studioInput; };
    document.addEventListener("pointerdown", pointer, true);
    document.addEventListener("keydown", keyboard, true);
    return () => {
      document.removeEventListener("pointerdown", pointer, true);
      document.removeEventListener("keydown", keyboard, true);
      keyboard();
    };
  }, []);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (stored === "dark" || stored === "light") setTheme(stored);
    } catch {
      // Ignore storage access errors in restricted browsing contexts.
    }
    const preference = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setPrefersDark(preference.matches);
    sync();
    preference.addEventListener("change", sync);
    return () => preference.removeEventListener("change", sync);
  }, []);

  const colorMode = theme === "auto" ? (prefersDark ? "dark" : "light") : theme;
  useEffect(() => {
    document.documentElement.setAttribute("data-ds-mode", colorMode);
  }, [colorMode]);

  function changeTheme(next: ThemePreference) {
    setTheme(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // The current choice still applies in this tab.
    }
  }

  const pathname = usePathname() ?? "/";
  if (pathname === "/auth/callback" || pathname === "/auth/store") {
    return <>{children}</>;
  }
  return (
    <StudioProvider oidcConfig={oidcConfig}>
      <StudioWorkspaceFrame colorMode={colorMode} theme={theme} changeTheme={changeTheme} pathname={pathname}>
        {children}
      </StudioWorkspaceFrame>
    </StudioProvider>
  );
}

function StudioWorkspaceFrame({
  colorMode,
  theme,
  changeTheme,
  children,
  pathname,
}: {
  readonly children: ReactNode;
  readonly pathname: string;
  readonly colorMode: ArchwayMode;
  readonly theme: ThemePreference;
  readonly changeTheme: (value: ThemePreference) => void;
}) {
  const router = useRouter();
  const params = useSearchParams();
  const [signInBusy, setSignInBusy] = useState(false);
  const [signInLocalError, setSignInLocalError] = useState<string | null>(null);

  const {
    authStatus,
    authReason,
    appsUrl,
    authError,
    launchStoreId,
    consoleSession,
    activeWorkspaceId,
    overview,
    canWrite,
    overviewError,
    refreshOverview, canUseDefaultWorkspace, selectWorkspaceId,
    signInWithConsole,
    signOutConsole,
  } = useStudio();

  const consoleFrame = useConsoleFrame(consoleSession?.expiresAt ?? null);

  const current =
    pages.find((page) => page.href === pathname || pathname.startsWith(page.href + "/")) ?? pages[0]!;
  const currentSettings = current.id === "settings" ? settingsSection(params.get("section")) : null;
  const subject = consoleSession?.claims.sub;
  const historyKey = authStatus === "authenticated" && subject && activeWorkspaceId
    ? "connections.recent." + JSON.stringify([subject, consoleSession.claims.orgId, activeWorkspaceId])
    : null;

  function recentPages() {
    if (!historyKey) return [];
    try {
      const ids = sessionStorage.getItem(historyKey)?.split(",") ?? [];
      return ids.flatMap(id => pages.filter(page => page.id === id));
    } catch {
      return [];
    }
  }

  useEffect(() => {
    if (!historyKey) return;
    try {
      const previous = sessionStorage.getItem(historyKey)?.split(",") ?? [];
      const ids = [current.id, ...previous.filter(id => id !== current.id)].slice(0, 5);
      sessionStorage.setItem(historyKey, ids.join(","));
    } catch {
      // Search actions remain available when the browser blocks storage.
    }
  }, [historyKey, current.id]);

  function search(query: string) {
    const q = query.trim(),
      encoded = encodeURIComponent(q),
      results: FrameSearchResult[] = [];
    const profileSearchHref = "/profiles?search=" + encoded;
    function add(label: string, href: string, group: string, always = false, detail?: string, icon?: ReactNode) {
      if (always || label.toLowerCase().includes(q.toLowerCase()))
        results.push({
          label,
          id: href,
          group,
          detail,
          icon,
          onSelect: () => navigateFromSearch(() => {
            // Next keeps the same page mounted when the search URL has not changed.
            if (href === profileSearchHref && pathname === "/profiles" && params.get("search") === q) {
              window.dispatchEvent(new Event("studio-repeat-profile-search"));
              return;
            }
            router.push(href);
          }),
        });
    }
    if (!q) {
      for (const page of recentPages()) add(page.label, page.href, "Recent");
      add("Follow an order", "/debugger?tab=trace", "Do");
      if (canWrite) {
        add("Add source", "/sources?add=1", "Do");
        add("Add destination", "/destinations?add=1", "Do");
      }
      return results;
    }
    add("Follow order " + q, "/debugger?tab=trace&order=" + encoded, "Orders", true, "Purchase, refunds and sends", <Route size={16} />);
    add("Follow an order", "/debugger?tab=trace", "Orders");
    add("Search profiles for " + q, profileSearchHref, "Profiles", true,
      /^\d+$/.test(q) ? "Customer number" : "Email, external ID, profile ID or name", <Users size={16} />);
    if (/^[a-z0-9._-]+$/i.test(q))
      add("Activity named " + q, "/debugger?event=" + encoded, "Events", true, "Filter activity by event name", <Activity size={16} />);
    if (/^\d+$/.test(q)) add("Destinations", "/destinations", "Go to", true, undefined, <ArrowUpRight size={16} />);
    const aliases: Record<string, string> = {
      "/debugger": "debugger",
      "/schemas": "schemas",
      "/audiences": "audiences",
      "/sources": "write key",
    };
    for (const page of pages)
      add(page.label, page.href, "Pages", aliases[page.href]?.includes(q.toLowerCase()));
    add("Delivery queue", "/destinations?tab=dlq", "Pages", "dlq".includes(q.toLowerCase()));
    for (const section of settingsSections) {
      if (section.id !== "general") add(section.label, section.href, "Settings");
    }
    if (canWrite) add("Add source", "/sources?add=1", "Sources");
    for (const item of overview?.sources_summary ?? [])
      add(humanizeSourceName(item.name, item.kind), "/sources/" + encodeURIComponent(item.id), "Sources");
    if (canWrite) add("Add destination", "/destinations?add=1", "Destinations");
    for (const item of overview?.destinations_summary ?? [])
      add(item.name, "/destinations/" + encodeURIComponent(item.id), "Destinations");
    return results;
  }
  const activeStoreDisplay = resolveActiveStoreDisplay({
    consoleSession,
    consoleFrame,
    workspaceName: overview?.workspace.name,
    workspaceShopDomain: overview?.workspace.shop_domain,
    activeWorkspaceId,
    isRedirecting: authStatus === "redirecting" || authStatus === "hydrating",
    isBlocked: authStatus === "sign_in_required" || authStatus === "unconfigured",
  });

  const shadowBadge = resolveShadowBadge(overview?.dry_run_mode);

  async function handleStartSignIn(storeId?: string) {
    setSignInLocalError(null);
    setSignInBusy(true);
    try {
      await signInWithConsole(storeId);
    } catch (err) {
      setSignInLocalError(err instanceof Error ? err.message : "Could not start Archway Console sign-in.");
      setSignInBusy(false);
    }
  }

  const workspaceReady = authStatus === "authenticated" && activeWorkspaceId !== null;
  const storeControl: FrameStoreControl | undefined =
    workspaceReady
      ? {
          kind: "fixed",
          name: activeStoreDisplay.name,
          host: activeStoreDisplay.host,
        }
      : undefined;

  if (authStatus === "hydrating" || authStatus === "redirecting") {
    return <OpeningConnections recovery={authStatus === "redirecting" ? "sign-in" : undefined} />;
  }

  if (authStatus === "sign_in_required" || authStatus === "unconfigured") {
    const unavailable = authStatus === "unconfigured";
    const error = signInLocalError ?? authError;
    const expired = error === "Your session expired. Sign in again to continue.";
    return (
      <main className="connections-entry grid min-h-dvh place-items-center px-4 py-12">
        <div className={`grid w-full justify-items-center gap-3 text-center ${expired || unavailable ? "max-w-[27.5rem] min-h-[342px] content-center rounded-ds-md border border-ds-line px-4 py-8" : "max-w-[25rem]"}`}>
          {error || unavailable ? <span className={`grid size-10 place-items-center rounded-ds-md ${expired || unavailable ? "bg-black text-white" : "bg-ds-subtle text-ds-foreground"}`}>
            {error && !expired && !unavailable ? <AlertTriangle aria-hidden className="size-5" /> : <ArchwayMark size={24} />}
          </span> : <AppIcon slug="connections" size="lg" />}
          <h1 className="text-lg font-semibold">
            {unavailable
              ? "Sign-in is unavailable"
              : authReason === "organization_mismatch"
                ? launchStoreId ? "Connections could not confirm the organization and store" : "Connections could not confirm the organization"
                : error
                  ? expired ? "Your session expired" : "Sign-in did not finish"
                  : authReason === "signed_out"
                    ? "You are signed out of Connections"
                    : "Sign in to Connections"}
          </h1>
          {unavailable ? (
            <>
              <p role="alert" className="text-sm text-ds-muted">Console sign-in has not been set up.</p>
              <Disclosure className="w-full text-left [&_summary]:px-4 [&_summary]:font-medium! [&_summary]:flex-row-reverse [&_summary]:justify-between [&_summary]:text-sm! [&_summary]:text-ds-foreground! open:[&_summary]:border-b open:[&_summary]:border-ds-line" summary="For developers">
                <div className="grid gap-3 pt-3 text-center text-[13px]">
                  <code>CONSOLE_OIDC_ISSUER</code>
                  <code>CONSOLE_OIDC_CLIENT_ID</code>
                  <code>CONSOLE_OIDC_AUDIENCE</code>
                </div>
              </Disclosure>
            </>
          ) : (
            <>
              {error ? <p role="alert" className="text-sm text-ds-muted">{expired ? "Sign in again to continue." : error}</p> : <p className="text-sm text-ds-muted">Sign in to go on.</p>}
              {(authReason === "organization_mismatch" || authReason === "auth_error") && appsUrl && (
                <a className="inline-flex min-h-10 items-center text-sm font-medium underline underline-offset-4" href={appsUrl}>
                  Back to Console
                </a>
              )}
              <Button
                variant="primary"
                disabled={signInBusy}
                onClick={() => void handleStartSignIn(launchStoreId ?? undefined)}
              >
                {signInBusy ? "Opening Console…" : error ? "Try again" : "Continue with Archway"}
              </Button>
            </>
          )}
        </div>
      </main>
    );
  }
  const counts: Record<string, number | undefined> = {
    destinations: overview?.counts.deliveries_dead_total,
  };
  const menu = groups.map((group) => ({
    ...group,
    items: group.items.map((item) => {
      const count = counts[item.id];
      return count && count > 0 ? { ...item, count } : item;
    }),
  }));
  return (
    <AppFrame
      appSlug="connections"
      appName={
        typeof consoleFrame === "object"
          ? (consoleFrame.apps.find((app) => app.slug === "connections")?.name ?? "Connections")
          : "Connections"
      }
      keepPrimaryOnPanel={pathname === "/debugger" || (pathname.startsWith("/destinations/") && params.get("tab") === "mappings")}
      console={consoleFrame}
      title={currentSettings?.label ?? current.label}
      appHome="/"
      nav={currentSettings ? {
        kind: "menu",
        currentId: currentSettings.id,
        back: { label: "Connections", href: "/" },
        groups: [{ items: settingsSections }],
      } : { kind: "menu", currentId: current.id, groups: menu, settings }}
      {...(storeControl ? { store: storeControl } : {})}
      {...(workspaceReady
        ? { search: { label: "Search Connections", onSearchApp: search } }
        : {})}
      account={{
        ...resolveAccount(consoleSession, consoleFrame),
        theme: { value: theme, onChange: changeTheme },
        items: [
          ...(authStatus === "authenticated"
            ? [
                {
                  label: "Sign out",
                  icon: "arrow" as const,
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
      <div data-split-page={["debugger", "destinations", "profiles"].includes(current.id) || undefined}
        className={`flex w-full min-w-0 flex-col gap-6 ${current.id === "settings" ? "max-w-6xl" : ""}`}>
        {authStatus === "authenticated" && (shadowBadge || overviewError) && <div className={shadowBadge && overviewError && current.id !== "overview" ? "grid items-center gap-4 lg:grid-cols-2" : "grid gap-3"}>
        {authStatus === "authenticated" && shadowBadge ? (
          <div
            role="status"
            aria-label="Shadow dry-run mode"
            className="flex flex-wrap items-center gap-2.5 rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-3 text-[13px]"
          >
            <AlertTriangle className="size-4 shrink-0 text-ds-warning" aria-hidden="true" />
            <strong className="text-sm font-medium">{shadowBadge.label}</strong>
            <span className="text-ds-muted">{shadowBadge.description}</span>
          </div>
        ) : null}

        {authStatus === "authenticated" && overviewError && current.id === "overview" ? (
          <>
          <PageActions><OverviewRange /></PageActions>
          <EmptyState
            icon={<AlertTriangle aria-hidden="true" />}
            role="alert"
            title="Could not load overview"
            description={["unavailable", "The request failed. Try again.", "Could not load the workspace overview."].includes(overviewError) ? "Workspace figures are unavailable." : overviewError}
            primaryLabel="Try again"
            onPrimary={() => void refreshOverview()}
          />
          </>
        ) : authStatus === "authenticated" && overviewError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-3 text-sm"
          >
            <div className="flex flex-wrap items-center gap-2">
              <AlertTriangle className="size-4 shrink-0 text-ds-danger" aria-hidden="true" />
              <strong className="font-medium">Could not load overview</strong>
              <span className="text-[13px] text-ds-muted">{["The request failed. Try again.", "Could not load the workspace overview."].includes(overviewError) ? "Try again in a moment." : overviewError}</span>
            </div>
            <Button variant="secondary" size="sm" onClick={() => void refreshOverview()} className="gap-1.5">
              <span>Try again</span>
            </Button>
          </div>
        ) : null}

        {canUseDefaultWorkspace && <Button variant="secondary" size="sm" onClick={() => selectWorkspaceId(null)}>Use default workspace</Button>}
        </div>}
        {!workspaceReady && !overviewError ? (
          pathname === "/" ? (
            <OverviewLoading message="Loading Connections…" />
          ) : (
            <LoadingList label={`Loading ${currentSettings?.label ?? current.label}…`} />
          )
        ) : workspaceReady ? (
          <Fragment key={activeWorkspaceId}>{children}</Fragment>
        ) : null}
      </div>
    </AppFrame>
  );
}
