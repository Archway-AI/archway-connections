"use client";

import { useEffect, useRef, useState } from "react";
import { OpeningConnections } from "../../../components/OpeningConnections.tsx";
import { ArchwayMark } from "@archwayai/ui/brand";
import Link from "next/link";
import { LINK_BUTTON } from "../../../components/AddDestinationModal.tsx";
import {
  clearAutoStartConsoleLaunch,
  clearOidcSignedOut,
  consoleAppsUrl,
  type ClientOidcConfig,
} from "../../../lib/oidc-session.ts";
import { StoreRefusedError, cancelledLaunchHref, completeOidcCallback, isStandaloneOidcContext } from "../../../lib/oidc-sso.ts";

export function ConsoleAuthCallbackClient({
  oidcConfig,
}: {
  readonly oidcConfig?: ClientOidcConfig | null | undefined;
}) {
  const callback = useRef<ReturnType<typeof completeOidcCallback> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryHref, setRetryHref] = useState<string | null>(null);
  const [appsUrl, setAppsUrl] = useState<string | null>(null);
  const [storesUrl, setStoresUrl] = useState<string | null>(null);
  const [storeRefused, setStoreRefused] = useState(false);

  useEffect(() => {
    if (!isStandaloneOidcContext()) {
      setError("Console sign-in is available in standalone Connections Studio.");
      return;
    }
    const issuerUrl =
      oidcConfig === null
        ? ""
        : oidcConfig?.issuerUrl?.trim() || process.env.NEXT_PUBLIC_OIDC_ISSUER_URL?.trim() || "";
    const clientId =
      oidcConfig === null
        ? ""
        : oidcConfig?.clientId?.trim() || process.env.NEXT_PUBLIC_OIDC_CLIENT_ID?.trim() || "";
    if (!callback.current) {
      const url = new URL(window.location.href);
      const codes = url.searchParams.getAll("code");
      const states = url.searchParams.getAll("state");
      window.history.replaceState(window.history.state, "", url.pathname);
      const code = codes.length === 1 ? codes[0] : null;
      const state = states.length === 1 ? states[0] : null;
      if (!codes.length) setRetryHref(cancelledLaunchHref(url, { issuerUrl, clientId }));
      callback.current =
        code && state && !url.searchParams.has("error")
          ? completeOidcCallback({
              code,
              state,
              tokenProxyPath: "/api/auth/oidc-token",
              expectedClient: { issuerUrl, clientId },
            })
          : Promise.reject(new Error("Open Connections to start again."));
    }

    let active = true;
    void callback.current.then(
      ({ returnTo }) => {
        clearAutoStartConsoleLaunch();
        clearOidcSignedOut();
        if (active) window.location.replace(returnTo);
      },
      (failure: unknown) => {
        if (!active) return;
        setAppsUrl(consoleAppsUrl(issuerUrl));
        setError(failure instanceof Error && failure.message.trim() ? failure.message : "Console sign-in failed.");
        if (failure instanceof StoreRefusedError) setStoreRefused(true);
        if (failure instanceof StoreRefusedError && issuerUrl) {
          try {
            const resolved = new URL("/stores", issuerUrl);
            if (resolved.protocol === "https:" || resolved.protocol === "http:") {
              setStoresUrl(resolved.toString());
            }
          } catch {
            // Ignore invalid issuer URL fallback.
          }
        }
      },
    );
    return () => {
      active = false;
    };
  }, [oidcConfig]);

  if (storeRefused) {
    return (
      <main className="connections-entry grid min-h-dvh place-items-center px-4 py-10 text-center">
        <section className="grid max-w-md justify-items-center gap-3" aria-labelledby="store-refused-title">
          <span className="grid size-10 place-items-center rounded-ds-sm bg-ds-foreground text-ds-background">
            <ArchwayMark size={24} />
          </span>
          <h1 id="store-refused-title" className="text-lg font-semibold">You do not have access to this store</h1>
          <p className="text-sm text-ds-muted">Choose a store you can open in Console.</p>
          <p className="text-sm text-ds-muted" role="alert">{error}</p>
          <div className="flex flex-wrap justify-center gap-2">
            {storesUrl && <a href={storesUrl} className={LINK_BUTTON.primary}>Choose another store in Console</a>}
            {appsUrl ? (
              <a href={appsUrl} className={LINK_BUTTON.secondary}>Back to Console</a>
            ) : (
              <Link href="/?auth_error=1" className={LINK_BUTTON.secondary}>Back to Connections</Link>
            )}
          </div>
        </section>
      </main>
    );
  }

  if (error === null) return <OpeningConnections recovery="connections" />;

  const keepSelection = retryHref !== null;
  const consoleLink = appsUrl && (
    <a href={appsUrl} className={keepSelection ? LINK_BUTTON.secondary : LINK_BUTTON.primary}>Back to Console</a>
  );
  const connectionsLink = (
    <Link
      href={retryHref ?? "/?auth_error=1"}
      prefetch={false}
      className={keepSelection || !appsUrl ? LINK_BUTTON.primary : LINK_BUTTON.secondary}
    >
      Back to Connections
    </Link>
  );

  return (
    <main className="connections-entry grid min-h-dvh place-items-center px-4 py-10">
      <section className="grid w-full max-w-md justify-items-center gap-3 text-center" aria-labelledby="console-callback-title">
        <span className="grid size-10 place-items-center rounded-ds-sm bg-ds-foreground text-ds-background">
          <ArchwayMark size={24} />
        </span>
        <h1 className="text-lg font-semibold tracking-tight text-ds-foreground" id="console-callback-title">
          Sign-in did not finish
        </h1>
        <div className="space-y-3">
          <p role="alert" className="text-sm text-ds-muted">
            {error}
          </p>
          {appsUrl && (
            <p className="text-sm text-ds-muted">
              {keepSelection
                ? "Keep your selection in Connections or choose another organization or store in Console."
                : "To choose an organization or store, go back to Console."}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-center gap-4">
            {keepSelection ? connectionsLink : consoleLink}
            {keepSelection ? consoleLink : connectionsLink}
          </div>
        </div>
      </section>
    </main>
  );
}
