import { useEffect, useState } from "react";

export function OpeningConnections({ redirecting = false }: { readonly redirecting?: boolean }) {
  const [showReturn, setShowReturn] = useState(false);

  // Avoid flashing the recovery action during a normal trip to Console.
  useEffect(() => {
    if (!redirecting) return;
    const timer = window.setTimeout(() => setShowReturn(true), 2000);
    return () => window.clearTimeout(timer);
  }, [redirecting]);

  return (
    <main className="grid min-h-dvh place-items-center bg-ds-background p-5">
      <div className="grid justify-items-center gap-4">
        <p role="status" className="text-sm text-ds-muted">Opening Connections…</p>
        {redirecting && showReturn && (
          <a className="rounded-ds-sm border border-ds-line bg-ds-card px-3 py-2 text-sm font-medium" href="/?signed_out=1">
            Back to sign-in
          </a>
        )}
      </div>
    </main>
  );
}
