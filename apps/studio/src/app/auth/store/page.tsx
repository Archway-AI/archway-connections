import { resolveServerOidcConfig } from "../../../lib/oidc-server.ts";
import { ConsoleStoreSignInClient } from "./ConsoleStoreSignInClient.tsx";

export const dynamic = "force-dynamic";

export default function ConsoleStorePage() {
  const oidcConfig = resolveServerOidcConfig();
  return <ConsoleStoreSignInClient oidcConfig={oidcConfig} />;
}
