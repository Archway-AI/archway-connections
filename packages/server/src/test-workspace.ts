import { and, eq } from "drizzle-orm";
import { sources } from "./db/schema.ts";
import type { Deps } from "./deps.ts";

export async function isIsolatedTestWorkspace(
  tx: Deps, workspaceId: string, routes: readonly { testMode: boolean }[],
) {
  if (routes.some(route => !route.testMode)) return false;
  const [production] = await tx.db.select({ id: sources.id }).from(sources)
    .where(and(eq(sources.workspaceId, workspaceId), eq(sources.environment, "production"))).limit(1);
  return !production;
}
