// Pin Unicode 17 Format + Default_Ignorable_Code_Point across runtimes. Use
// literal ranges so PostgreSQL and JS share a compact character class, even
// for supplementary tags and selectors. Neither expression changes stored names.
function characterClass(ranges: readonly (number | [number, number])[]) {
  return "[" + ranges.map(range => typeof range === "number" ? String.fromCodePoint(range)
    : String.fromCodePoint(range[0]) + "-" + String.fromCodePoint(range[1])).join("") + "]";
}

export const LIST_LABEL_HIDDEN = characterClass([
  0xad, 0x34f, [0x600, 0x605], 0x61c, 0x6dd, 0x70f, [0x890, 0x891], 0x8e2,
  [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f],
  [0x202a, 0x202e], [0x2060, 0x206f], 0x3164, [0xfe00, 0xfe0f], 0xfeff, 0xffa0,
  [0xfff0, 0xfffb], 0x110bd, 0x110cd, [0x13430, 0x1343f], [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a], [0xe0000, 0xe0fff],
]);
export const LIST_LABEL_SPACES = characterClass([
  [9, 13], 32, 0x85, 0xa0, 0x1680, [0x2000, 0x200a], 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]) + "+";
const hidden = new RegExp(LIST_LABEL_HIDDEN, "gu");
const spaces = new RegExp(LIST_LABEL_SPACES, "gu");

export function listLabelKey(name: string): string {
  // Invisible characters can separate a base letter from its combining mark.
  return name.replace(hidden, "").normalize("NFKC").replace(spaces, " ").trim();
}
