"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  canAutoStartConsoleLaunch,
  clearAutoStartConsoleLaunch,
  clearOidcSession,
  clearOidcSignedOut,
  getActiveOidcSession,
  isOidcSignedOut,
  isStandaloneOidcContext,
  markAutoStartConsoleLaunch,
  markOidcSignedOut,
  planConsoleLaunch,
  stripConsoleAuthParams,
  type ClientOidcConfig,
  type ConsoleLaunchReason,
  type OidcSession,
} from "../lib/oidc-session.ts";
import { buildConsoleSignInUrl } from "../lib/oidc-sso.ts";
import {
  StudioApiError,
  studioFetch,
  studioMutate,
  type StudioMutationMethod,
} from "../lib/studio-client.ts";
import type { StudioOverviewResponse } from "../lib/types.ts";

export type StudioAuthStatus =
  | "hydrating"
  | "redirecting"
  | "authenticated"
  | "sign_in_required"
  | "unconfigured";

export type ConsoleSessionView = Pick<OidcSession, "claims" | "expiresAt" | "storeId" | "tenantId">;

export interface StudioContextValue {
  readonly authStatus: StudioAuthStatus;
  readonly authReason: ConsoleLaunchReason;
  readonly authError: string | null;
  readonly launchStoreId: string | null;
  readonly consoleSession: ConsoleSessionView | null;
  readonly activeWorkspaceId: string | null;
  readonly selectWorkspaceId: (workspaceId: string) => void;
  readonly overview: StudioOverviewResponse | null;
  readonly overviewLoading: boolean;
  readonly overviewError: string | null;
  readonly canWrite: boolean;
  readonly refreshOverview: () => Promise<void>;
  readonly signInWithConsole: (storeId?: string) => Promise<void>;
  readonly signOutConsole: () => void;
  readonly fetchJson: <T>(path: string, signal?: AbortSignal) => Promise<T>;
  readonly mutateJson: <T>(
    path: string,
    options: {
      readonly method: StudioMutationMethod;
      readonly body?: unknown;
      readonly signal?: AbortSignal | undefined;
    },
  ) => Promise<T>;
}

const StudioContext = createContext<StudioContextValue | null>(null);

function toSessionView(session: OidcSession): ConsoleSessionView {
  return {
    claims: session.claims,
    expiresAt: session.expiresAt,
    storeId: session.storeId,
    tenantId: session.tenantId,
  };
}

function resolveClientOidcConfig(
  oidcConfig?: ClientOidcConfig | null,
): ClientOidcConfig | null {
  if (oidcConfig === null) return null;
  const issuerUrl =
    oidcConfig?.issuerUrl?.trim() || process.env.NEXT_PUBLIC_OIDC_ISSUER_URL?.trim() || "";
  const clientId =
    oidcConfig?.clientId?.trim() || process.env.NEXT_PUBLIC_OIDC_CLIENT_ID?.trim() || "";
  if (!issuerUrl || !clientId) return null;
  const resource =
    oidcConfig?.resource?.trim() || process.env.NEXT_PUBLIC_OIDC_RESOURCE?.trim() || undefined;
  const scopes =
    oidcConfig?.scopes?.trim() || process.env.NEXT_PUBLIC_OIDC_SCOPES?.trim() || undefined;
  return {
    issuerUrl,
    clientId,
    ...(resource ? { resource } : {}),
    ...(scopes ? { scopes } : {}),
  };
}

export function StudioProvider({
  children,
  oidcConfig,
}: {
  readonly children: ReactNode;
  readonly oidcConfig?: ClientOidcConfig | null | undefined;
}) {
  const resolvedOidcConfig = useMemo(() => resolveClientOidcConfig(oidcConfig), [oidcConfig]);
  const [authStatus, setAuthStatus] = useState<StudioAuthStatus>("hydrating");
  const [authReason, setAuthReason] = useState<ConsoleLaunchReason>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [launchStoreId, setLaunchStoreId] = useState<string | null>(null);
  const [consoleSession, setConsoleSession] = useState<ConsoleSessionView | null>(null);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [overview, setOverview] = useState<StudioOverviewResponse | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const autoLaunchRef = useRef<string | null>(null);

  const signInWithConsole = useCallback(
    async (storeId?: string, returnToOverride?: string) => {
      if (!resolvedOidcConfig || !isStandaloneOidcContext()) {
        throw new Error("Console sign-in is not configured for this environment.");
      }
      clearOidcSignedOut();
      const returnTo =
        returnToOverride ??
        stripConsoleAuthParams(window.location.pathname, window.location.search);
      const url = await buildConsoleSignInUrl({
        oidcConfig: resolvedOidcConfig,
        returnTo,
        ...(storeId ? { storeId } : {}),
      });
      window.location.assign(url);
    },
    [resolvedOidcConfig],
  );

  const signOutConsole = useCallback(() => {
    clearOidcSession();
    markOidcSignedOut();
    setConsoleSession(null);
    setOverview(null);
    setActiveWorkspaceId(null);
    setAuthReason("signed_out");
    setAuthError(null);
    setAuthStatus("sign_in_required");
    if (typeof window !== "undefined") {
      window.location.assign("/?signed_out=1");
    }
  }, []);

  useEffect(() => {
    const consoleEnabled = Boolean(resolvedOidcConfig && isStandaloneOidcContext());
    const activeSession = consoleEnabled ? getActiveOidcSession() : null;
    const plan = planConsoleLaunch({
      pathname: window.location.pathname,
      search: window.location.search,
      consoleSsoEnabled: consoleEnabled,
      activeSession,
      signedOut: isOidcSignedOut(),
      canAutoStart: (targetKey) =>
        autoLaunchRef.current === targetKey || canAutoStartConsoleLaunch(targetKey),
    });

    if (plan.action === "unconfigured") {
      setLaunchStoreId(plan.storeId);
      setAuthReason(null);
      setAuthError(null);
      setAuthStatus("unconfigured");
      return;
    }

    if (plan.action === "invalid_store_id") {
      setLaunchStoreId(null);
      setAuthReason("auth_error");
      setAuthError(plan.message);
      setAuthStatus("sign_in_required");
      return;
    }

    if (plan.action === "auto_sign_in") {
      setLaunchStoreId(plan.storeId ?? null);
      setAuthReason(null);
      setAuthError(null);
      setAuthStatus("redirecting");
      if (autoLaunchRef.current !== plan.targetKey) {
        autoLaunchRef.current = plan.targetKey;
        clearOidcSession();
        clearOidcSignedOut();
        setConsoleSession(null);
        markAutoStartConsoleLaunch(plan.targetKey);
        void signInWithConsole(plan.storeId, plan.returnTo).catch((err: unknown) => {
          autoLaunchRef.current = null;
          setAuthReason("auth_error");
          setAuthError(
            err instanceof Error ? err.message : "Could not start Archway Console sign-in.",
          );
          setAuthStatus("sign_in_required");
        });
      }
      return;
    }

    if (plan.action === "sign_in_required") {
      setLaunchStoreId(plan.storeId);
      setAuthReason(plan.reason ?? null);
      setAuthError(plan.message ?? null);
      setAuthStatus("sign_in_required");
      return;
    }

    if (activeSession) {
      clearAutoStartConsoleLaunch();
      clearOidcSignedOut();
      const nextUrl = stripConsoleAuthParams(window.location.pathname, window.location.search);
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (nextUrl !== currentUrl) {
        window.history.replaceState(window.history.state, "", nextUrl);
      }
      setConsoleSession(toSessionView(activeSession));
      setAuthReason(null);
      setAuthError(null);
      setAuthStatus("authenticated");
      return;
    }

    setAuthStatus("sign_in_required");
  }, [resolvedOidcConfig, signInWithConsole]);

  const handleUnauthorizedError = useCallback((err: unknown) => {
    if (err instanceof StudioApiError && err.status === 401) {
      clearOidcSession();
      setConsoleSession(null);
      setOverview(null);
      setAuthReason("auth_error");
      setAuthError("Your Archway Console session expired. Sign in again to continue.");
      setAuthStatus("sign_in_required");
    }
  }, []);

  const fetchJson = useCallback(
    async <T,>(path: string, signal?: AbortSignal): Promise<T> => {
      try {
        return await studioFetch<T>(path, {
          workspaceId: activeWorkspaceId,
          signal,
        });
      } catch (err) {
        handleUnauthorizedError(err);
        throw err;
      }
    },
    [activeWorkspaceId, handleUnauthorizedError],
  );

  const mutateJson = useCallback(
    async <T,>(
      path: string,
      options: {
        readonly method: StudioMutationMethod;
        readonly body?: unknown;
        readonly signal?: AbortSignal | undefined;
      },
    ): Promise<T> => {
      try {
        return await studioMutate<T>(path, {
          method: options.method,
          body: options.body,
          workspaceId: activeWorkspaceId,
          signal: options.signal,
        });
      } catch (err) {
        handleUnauthorizedError(err);
        throw err;
      }
    },
    [activeWorkspaceId, handleUnauthorizedError],
  );

  const canWrite = overview?.session_context?.local_role === "operator";

  const refreshOverview = useCallback(async () => {
    if (authStatus !== "authenticated") return;
    setOverviewLoading(true);
    setOverviewError(null);
    try {
      const data = await fetchJson<StudioOverviewResponse>("/api/studio/overview");
      setOverview(data);
      if (data.session_context?.workspace_id && !activeWorkspaceId) {
        setActiveWorkspaceId(data.session_context.workspace_id);
      }
    } catch (err) {
      setOverviewError(err instanceof Error ? err.message : "Failed to load workspace overview.");
    } finally {
      setOverviewLoading(false);
    }
  }, [authStatus, fetchJson, activeWorkspaceId]);

  useEffect(() => {
    if (authStatus !== "authenticated") return;
    void refreshOverview();
  }, [authStatus, activeWorkspaceId, refreshOverview]);

  const selectWorkspaceId = useCallback((workspaceId: string) => {
    setActiveWorkspaceId(workspaceId);
  }, []);

  const value = useMemo<StudioContextValue>(
    () => ({
      authStatus,
      authReason,
      authError,
      launchStoreId,
      consoleSession,
      activeWorkspaceId,
      selectWorkspaceId,
      overview,
      overviewLoading,
      overviewError,
      canWrite,
      refreshOverview,
      signInWithConsole: (storeId?: string) => signInWithConsole(storeId),
      signOutConsole,
      fetchJson,
      mutateJson,
    }),
    [
      authStatus,
      authReason,
      authError,
      launchStoreId,
      consoleSession,
      activeWorkspaceId,
      selectWorkspaceId,
      overview,
      overviewLoading,
      overviewError,
      canWrite,
      refreshOverview,
      signInWithConsole,
      signOutConsole,
      fetchJson,
      mutateJson,
    ],
  );

  return <StudioContext.Provider value={value}>{children}</StudioContext.Provider>;
}

export function useStudio(): StudioContextValue {
  const ctx = useContext(StudioContext);
  if (!ctx) {
    throw new Error("useStudio must be used inside StudioProvider.");
  }
  return ctx;
}
