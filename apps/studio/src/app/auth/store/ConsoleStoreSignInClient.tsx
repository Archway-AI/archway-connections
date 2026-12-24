"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  clearOidcSession,
  getActiveOidcSession,
  isStandaloneOidcContext,
  oidcStoreId,
  type ClientOidcConfig,
} from "../../../lib/oidc-session.ts";
import { buildConsoleSignInUrl, safeReturnTo } from "../../../lib/oidc-sso.ts";

class InvalidConsoleStoreError extends Error {
  constructor() {
    super("Console link did not include a valid store ID.");
  }
}

async function nextAddress(oidcConfig: ClientOidcConfig | null | undefined): Promise<string> {
  const { hash, origin, search } = window.location;
  const params = new URLSearchParams(search);
  const page = safeReturnTo((params.get("to") ?? "/") + hash, origin);
  if (!isStandaloneOidcContext() || !params.has("store_id")) return page;
  const storeValues = params.getAll("store_id");
  if (storeValues.length !== 1) throw new InvalidConsoleStoreError();
  let storeId: string | null;
  try {
    storeId = oidcStoreId(storeValues[0]?.trim() ?? undefined);
  } catch {
    throw new InvalidConsoleStoreError();
  }
  if (storeId === null || getActiveOidcSession()?.storeId === storeId) return page;
  clearOidcSession();
  return buildConsoleSignInUrl({
    storeId,
    returnTo: page,
    oidcConfig,
  });
}

export function ConsoleStoreSignInClient({
  oidcConfig,
}: {
  readonly oidcConfig?: ClientOidcConfig | null | undefined;
}) {
  const started = useRef(false);
  const unconfigured = oidcConfig === null;
  const [invalidStore, setInvalidStore] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (unconfigured || started.current) return;
    started.current = true;
    nextAddress(oidcConfig).then(
      (address) => window.location.replace(address),
      (failure: unknown) => {
        if (failure instanceof InvalidConsoleStoreError) {
          setInvalidStore(true);
        } else {
          setFailed(true);
        }
      },
    );
  }, [oidcConfig, unconfigured]);

  return (
    <div className="flex min-h-dvh items-center justify-center bg-ds-ground px-6 py-12">
      <section
        className="w-full max-w-md space-y-4 rounded-ds-lg border border-ds-line bg-ds-card p-6 shadow-sm"
        aria-labelledby="console-store-title"
      >
        <h1
          className="text-lg font-semibold tracking-tight text-ds-foreground"
          id="console-store-title"
        >
          Opening your workspace
        </h1>
        {unconfigured ? (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-ds-danger">
              Console sign-in is not configured for this environment.
            </p>
            <Link href="/" className="text-sm font-medium text-ds-accent underline">
              Back to Connections
            </Link>
          </div>
        ) : invalidStore ? (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-ds-danger">
              Console link did not include a valid store ID.
            </p>
            <Link href="/?auth_error=1" className="text-sm font-medium text-ds-accent underline">
              Back to Connections
            </Link>
          </div>
        ) : failed ? (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-ds-danger">
              Console did not answer.
            </p>
            <div className="flex items-center gap-4">
              <button
                type="button"
                className="cursor-pointer text-sm font-medium text-ds-accent underline"
                onClick={() => window.location.reload()}
              >
                Try again
              </button>
              <Link href="/?auth_error=1" className="text-sm font-medium text-ds-muted underline">
                Back to Connections
              </Link>
            </div>
          </div>
        ) : (
          <p role="status" className="text-sm text-ds-muted">
            Signing in with Console…
          </p>
        )}
      </section>
    </div>
  );
}
