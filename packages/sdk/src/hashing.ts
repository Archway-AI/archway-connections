// Identity hashing. Every vendor documents its own normalisation before SHA-256; these are the shared pieces. Vendor-specific rules live in the adapter.
import { createHash } from "node:crypto";

export const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
export const isSha256Hex = (value: string): boolean => /^[a-f0-9]{64}$/i.test(value);

/** Trim and lower-case. */
export const trimLower = (value: string): string => value.trim().toLowerCase();
