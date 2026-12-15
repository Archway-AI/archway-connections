import { AudienceCompileError, EXTERNAL_WAREHOUSE_KINDS } from "@archwayai/connections-cdp";
import { MissingCredentials } from "@archwayai/connections-sdk";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { MAX_WAREHOUSE_ROWS, WarehouseSafeError } from "./common.ts";
import { WarehouseAudienceExecutor, WarehouseConnectionRefSchema } from "./connections.ts";

const PreviewSchema = z.strictObject({
  connection_ref: WarehouseConnectionRefSchema,
  driver: z.enum(EXTERNAL_WAREHOUSE_KINDS),
  ir: z.unknown(),
  max_rows: z.number().int().min(1).max(MAX_WAREHOUSE_ROWS).default(10_000),
});

export function mountWarehouseRoutes(
  admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
): void {
  if (deps.cdpEnabled !== true) return;
  const executor = new WarehouseAudienceExecutor(deps);
  admin.post("/workspaces/:ws/cdp/audiences/warehouse-preview", bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const workspace = await workspaceOf(c.req.param("ws"));
    if (!workspace) return c.json({ error: "not_found" }, 404);
    const input = PreviewSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "invalid_body" }, 400);
    const { driver, connection_ref: ref, ir, max_rows: maxRows } = input.data;
    try {
      const matched = await executor.execute({ workspaceId: workspace.id, kind: driver, ref }, ir, { maxRows });
      return c.json({ matched: matched.length });
    } catch (error) {
      if (error instanceof MissingCredentials) return c.json({ error: "missing_credentials" }, 424);
      if (error instanceof AudienceCompileError) return c.json({ error: "compile_refused", detail: error.message }, 400);
      if (error instanceof WarehouseSafeError) {
        return c.json({ error: "warehouse_error", detail: error.message }, error.code === "upstream" ? 502 : 400);
      }
      throw error;
    }
  });
}
