// Secrets the service itself must be able to read back (an engine source's HMAC secret, erasure pending sink payloads)
// are sealed with AES-256-GCM (12-byte IV, full 16-byte auth tag) under CONNECTIONS_SECRET_KEY.
// Write keys are not: they are shown once and kept only as a SHA-256 hash.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export const key32 = (secretKey: string): Buffer => {
  const raw = Buffer.from(secretKey, "base64");
  if (raw.length !== 32) throw new Error("CONNECTIONS_SECRET_KEY must be 32 bytes, base64 encoded");
  return raw;
};

const derivedSealKey = (secretKey: string): Buffer =>
  Buffer.from(hkdfSync("sha256", key32(secretKey), Buffer.alloc(0), Buffer.from("archway-connections-seal-v2", "utf8"), 32));

export function seal(plain: string, secretKey: string, options: { aad?: string } = {}): string {
  const iv = randomBytes(GCM_IV_BYTES);
  const useV2 = options.aad !== undefined;
  const key = useV2 ? derivedSealKey(secretKey) : key32(secretKey);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: GCM_TAG_BYTES });
  if (useV2) cipher.setAAD(Buffer.from(options.aad!, "utf8"));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [useV2 ? "v2" : "v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

function unsealWithKey(version: "v1" | "v2", ivBuf: Buffer, tagBuf: Buffer, bodyBuf: Buffer, secretKey: string, aad?: string): string {
  const key = version === "v2" ? derivedSealKey(secretKey) : key32(secretKey);
  const decipher = createDecipheriv("aes-256-gcm", key, ivBuf, { authTagLength: GCM_TAG_BYTES });
  if (version === "v2") {
    if (aad === undefined) throw new Error("missing AAD for v2 sealed secret");
    decipher.setAAD(Buffer.from(aad, "utf8"));
  }
  decipher.setAuthTag(tagBuf);
  return Buffer.concat([decipher.update(bodyBuf), decipher.final()]).toString("utf8");
}

export function unseal(
  sealed: string,
  secretKey: string,
  options: { previousSecretKeys?: readonly string[]; aad?: string } = {},
): string {
  const parts = sealed.split(".");
  if (parts.length !== 4) throw new Error("unrecognised sealed secret");
  const [v, iv, tag, body] = parts as [string, string, string, string];
  if ((v !== "v1" && v !== "v2") || !iv || !tag || body === undefined) {
    throw new Error("unrecognised sealed secret");
  }
  const ivBuf = Buffer.from(iv, "base64url");
  const tagBuf = Buffer.from(tag, "base64url");
  if (ivBuf.length !== GCM_IV_BYTES || tagBuf.length !== GCM_TAG_BYTES) {
    throw new Error("invalid sealed secret parameters");
  }
  const bodyBuf = Buffer.from(body, "base64url");
  const keys = [secretKey, ...(options.previousSecretKeys ?? [])];
  let lastErr: unknown;
  for (const candidate of keys) {
    try {
      return unsealWithKey(v, ivBuf, tagBuf, bodyBuf, candidate, options.aad);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("failed to unseal secret");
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
