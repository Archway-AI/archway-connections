// Writes the event envelope as JSON Schema (draft 2020-12) from the zod source, so the pixel and other producers validate against one definition.
import { mkdirSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { CURRENCY_SCALES, EVENT_FIELD_CATALOG, EventEnvelope } from "../src/index.ts";

const schema = z.toJSONSchema(EventEnvelope, { io: "input", unrepresentable: "any" });
// The registry describes canonical storage. Input aliases are resolved by parseEvent before validation.
for (const field of EVENT_FIELD_CATALOG) {
  let target: z.core.JSONSchema.JSONSchema | undefined = schema;
  for (const key of field.path.split(".")) {
    const child: z.core.JSONSchema.JSONSchema | boolean | undefined = target?.properties?.[key];
    target = typeof child === "object" ? child : undefined;
  }
  if (target) target.description = field.description;
}
mkdirSync(new URL("../schema/", import.meta.url), { recursive: true });
writeFileSync(new URL("../schema/archway-event.v1.schema.json", import.meta.url), JSON.stringify({ $id: "https://schemas.archwayai.com/event-spec/1/event.json", title: "ArchwayEvent", ...schema,
  "x-archway-money": {
    storage: "Nonnegative safe integer minor units. Major aliases are decimals. Multiply by 10 raised to the currency exponent and round half up. Omitted means unknown.",
    exponents: CURRENCY_SCALES,
  },
  "x-archway-fields": EVENT_FIELD_CATALOG,
 }, null, 2) + "\n");
console.log("wrote packages/spec/schema/archway-event.v1.schema.json");
