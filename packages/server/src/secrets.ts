// Secrets the service itself must be able to read back (an engine source's HMAC secret) are sealed with AES-256-GCM under CONNECTIONS_SECRET_KEY.
// Write keys are not: they are shown once and kept only as a SHA-256 hash.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

const key32 = (secretKey: string): Buffer => {
  const raw = Buffer.from(secretKey, "base64");
  if (raw.length !== 32) throw new Error("CONNECTIONS_SECRET_KEY must be 32 bytes, base64 encoded");
  return raw;
};

export function seal(plain: string, secretKey: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key32(secretKey), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

export function unseal(sealed: string, secretKey: string): string {
  const [v, iv, tag, body] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || !body) throw new Error("unrecognised sealed secret");
  const decipher = createDecipheriv("aes-256-gcm", key32(secretKey), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
}

export const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

export function newWriteKey(): { key: string; prefix: string; hash: string } {
  const key = `wk_${randomBytes(24).toString("base64url")}`;
  return { key, prefix: key.slice(0, 8), hash: sha256Hex(key) };
}

/** Constant-time comparison of two secrets of any length (both are hashed first). */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}
