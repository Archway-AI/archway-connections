// Opaque cursors for keyset pagination over a text key: the base64url of the last key on the page.

export const MAX_CURSOR_LENGTH = 400;

export const encodeCursor = (key: string): string => Buffer.from(key, "utf8").toString("base64url");

/** The key a cursor names, or undefined when the cursor is not one this module produced. */
export function decodeCursor(cursor: string): string | undefined {
  const key = Buffer.from(cursor, "base64url").toString("utf8");
  return key.length > 0 && encodeCursor(key) === cursor ? key : undefined;
}
