export function parseUniqueJson(text: string): unknown {
  let members = 0;
  const input: unknown = JSON.parse(text, (_key, value: unknown) => {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) members += Object.keys(value).length;
    return value;
  });
  const written = text.replace(/"(?:[^"\\]|\\.)*"/g, "").match(/:/g)?.length ?? 0;
  if (written !== members) throw new Error("Duplicate keys");
  return input;
}
