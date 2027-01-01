// Shared by the list picker and PostgreSQL translate(). Keep stored names and IDs intact.
// Include soft hyphens, format and directional controls, joiners and variation selectors.
export const LIST_LABEL_IGNORABLES = "\u00ad\u034f\u061c\u180b\u180c\u180d\u180e\u180f" +
  "\u200b\u200c\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e" +
  "\u2060\u2061\u2062\u2063\u2064\u2065\u2066\u2067\u2068\u2069\u206a\u206b\u206c\u206d\u206e\u206f" +
  "\ufe00\ufe01\ufe02\ufe03\ufe04\ufe05\ufe06\ufe07\ufe08\ufe09\ufe0a\ufe0b\ufe0c\ufe0d\ufe0e\ufe0f\ufeff" +
  // Supplementary variation selectors can be invisible without a supporting font.
  Array.from({ length: 240 }, (_, index) => String.fromCodePoint(0xe0100 + index)).join("");
const ignorable = new Set(LIST_LABEL_IGNORABLES);

export function listLabelKey(name: string): string {
  const visible = Array.from(name.normalize("NFKC")).filter(char => !ignorable.has(char));
  return visible.join("").replace(/\s+/gu, " ").trim();
}
