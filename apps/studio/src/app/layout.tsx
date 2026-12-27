import type { Metadata } from "next";
import type { ReactNode } from "react";
import { StudioShell } from "../components/StudioShell.tsx";
import { resolveServerOidcConfig } from "../lib/oidc-server.ts";
import "./globals.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Archway Connections · Operator Studio",
  description:
    "Inspect live event pipelines, sources, destinations, identity graphs, schemas, audiences, and reverse ETL warehouse syncs across Archway Connections.",
};

export default function RootLayout({ children }: { readonly children: ReactNode }) {
  const oidcConfig = resolveServerOidcConfig();
  return (
    <html
      lang="en"
      data-ds-theme="archway"
      data-ds-surface="app"
      data-ds-preset="teal"
      data-ds-mode="light"
      suppressHydrationWarning
    >
      <body>
        <StudioShell oidcConfig={oidcConfig}>{children}</StudioShell>
      </body>
    </html>
  );
}
