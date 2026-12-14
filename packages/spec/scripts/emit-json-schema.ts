// Writes the event envelope as JSON Schema (draft 2020-12) from the zod source, so the pixel and other producers validate against one definition.
import { mkdirSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { EventEnvelope } from "../src/index.ts";

const schema = z.toJSONSchema(EventEnvelope, { io: "input", unrepresentable: "any" });
mkdirSync(new URL("../schema/", import.meta.url), { recursive: true });
writeFileSync(new URL("../schema/archway-event.v1.schema.json", import.meta.url), JSON.stringify({ $id: "https://schemas.archwayai.com/event-spec/1/event.json", title: "ArchwayEvent", ...schema }, null, 2) + "\n");
console.log("wrote packages/spec/schema/archway-event.v1.schema.json");
