import { resolveServerOidcConfig } from "../../../lib/oidc-server.ts";
import { ConsoleAuthCallbackClient } from "./ConsoleAuthCallbackClient.tsx";

export const dynamic = "force-dynamic";

export default function ConsoleAuthCallbackPage() {
  const oidcConfig = resolveServerOidcConfig();
  return <ConsoleAuthCallbackClient oidcConfig={oidcConfig} />;
}
