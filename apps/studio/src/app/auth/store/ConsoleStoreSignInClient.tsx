"use client";

import { useEffect, useRef, useState } from "react";
import { OpeningConnections } from "../../../components/OpeningConnections.tsx";
import { ArchwayMark } from "@archwayai/ui/brand";
import { Button } from "@archwayai/ui/ui";
import Link from "next/link";
import { LINK_BUTTON } from "../../../components/AddDestinationModal.tsx";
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
    super("Open the store again in Console. The link needs a valid store ID.");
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

  if (!unconfigured && !invalidStore && !failed) return <OpeningConnections recovery="connections" />;

  return (
    <main className="connections-entry grid min-h-dvh place-items-center px-4 py-10">
      <section className="grid w-full max-w-md justify-items-center gap-3 text-center" aria-labelledby="console-store-title">
        <span className="grid size-10 place-items-center rounded-ds-sm bg-ds-foreground text-ds-background">
          <ArchwayMark size={24} />
        </span>
        <h1 className="text-lg font-semibold tracking-tight text-ds-foreground" id="console-store-title">
          {unconfigured ? "Console sign-in is unavailable" : invalidStore ? "This store link is invalid" : "Console did not answer"}
        </h1>
        {unconfigured ? (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-ds-muted">
              This workspace has no Console sign-in.
            </p>
            <Link href="/" className={LINK_BUTTON.primary}>
              Back to Connections
            </Link>
          </div>
        ) : invalidStore ? (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-ds-muted">
              Open the store again in Console. The link needs a valid store ID.
            </p>
            <Link href="/?auth_error=1" className={LINK_BUTTON.primary}>
              Back to Connections
            </Link>
          </div>
        ) : (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-ds-muted">
              Try opening your workspace again.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="primary" onClick={() => window.location.reload()}
              >
                Try again
              </Button>
              <Link href="/?auth_error=1" className={LINK_BUTTON.secondary}>
                Back to Connections
              </Link>
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
