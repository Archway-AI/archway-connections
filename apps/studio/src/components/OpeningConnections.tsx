import { useEffect, useState } from "react";
import { signInRecoveryHref } from "../lib/opening-recovery.ts";

export function OpeningConnections({ recovery }: { readonly recovery?: "sign-in" | "connections" | undefined }) {
  const [showReturn, setShowReturn] = useState(false);

  // Give automatic entry time to finish before offering a way back.
  useEffect(() => {
    if (!recovery) return;
    const timer = window.setTimeout(() => setShowReturn(true), 2000);
    return () => window.clearTimeout(timer);
  }, [recovery]);

  const canReturn = recovery && showReturn;
  const label = recovery === "sign-in" ? "Back to sign-in" : "Back to Connections";

  return (
    <main className="connections-entry grid min-h-dvh place-items-center bg-ds-background p-5">
      <div className="grid justify-items-center gap-4">
        <div role="status" aria-atomic="true">
          <h1 className="text-sm font-normal text-ds-muted">Opening Connections…</h1>
          {canReturn && <span className="sr-only">{label} is now available.</span>}
        </div>
        {canReturn && (
          <a
            className="rounded-ds-sm border border-ds-line bg-ds-card px-3 py-2 text-sm font-medium"
            href={recovery === "sign-in" ? signInRecoveryHref(window.location) : "/?auth_error=1"}
          >
            {label}
          </a>
        )}
      </div>
    </main>
  );
}
