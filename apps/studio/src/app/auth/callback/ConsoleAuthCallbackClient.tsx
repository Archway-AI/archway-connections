"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  clearAutoStartConsoleLaunch,
  clearOidcSignedOut,
  type ClientOidcConfig,
} from "../../../lib/oidc-session.ts";
import {
  StoreRefusedError,
  completeOidcCallback,
  isStandaloneOidcContext,
} from "../../../lib/oidc-sso.ts";

export function ConsoleAuthCallbackClient({
  oidcConfig,
}: {
  readonly oidcConfig?: ClientOidcConfig | null | undefined;
}) {
  const callback = useRef<ReturnType<typeof completeOidcCallback> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [storesUrl, setStoresUrl] = useState<string | null>(null);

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
      callback.current =
        code && state && !url.searchParams.has("error")
          ? completeOidcCallback({
              code,
              state,
              tokenProxyPath: "/api/auth/oidc-token",
              expectedClient: { issuerUrl, clientId },
            })
          : Promise.reject(
              new Error("Console sign-in was cancelled or returned an incomplete response."),
            );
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
        setError(failure instanceof Error ? failure.message : "Console sign-in failed.");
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

  return (
    <div className="flex min-h-dvh items-center justify-center bg-ds-ground px-6 py-12">
      <section
        className="w-full max-w-md space-y-4 rounded-ds-lg border border-ds-line bg-ds-card p-6 shadow-sm"
        aria-labelledby="console-callback-title"
      >
        <h1
          className="text-lg font-semibold tracking-tight text-ds-foreground"
          id="console-callback-title"
        >
          Console sign-in
        </h1>
        {error ? (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-ds-danger">
              {error}
            </p>
            <div className="flex flex-wrap items-center gap-4">
              {storesUrl ? (
                <a href={storesUrl} className="text-sm font-medium text-ds-accent underline">
                  Choose another store in Console
                </a>
              ) : null}
              <Link href="/?auth_error=1" className="text-sm font-medium text-ds-accent underline">
                Back to Connections
              </Link>
            </div>
          </div>
        ) : (
          <p role="status" className="text-sm text-ds-muted">
            Completing sign-in…
          </p>
        )}
      </section>
    </div>
  );
}
