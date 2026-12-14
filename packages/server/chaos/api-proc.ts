// An API process for the chaos run: the real app and the real ingest path, with the chaos adapters.
import { serve } from "@hono/node-server";
import { createApp } from "../src/app.ts";
import { depsFromEnv } from "../src/config.ts";
import { chaosAdapters } from "./common.ts";

const { deps } = await depsFromEnv(process.env, { adapters: chaosAdapters(Number(process.env.CHAOS_VENDOR_BASE_PORT)) });
serve({ fetch: createApp(deps).fetch, port: Number(process.env.PORT) });
console.log(JSON.stringify({ msg: "chaos api listening", port: process.env.PORT }));
