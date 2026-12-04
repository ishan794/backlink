import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "crypto";
import { CONFIG } from "../config/env.js";

/**
 * Connected social-account tokens at rest: AES-256-GCM, "v1:" + base64(iv|tag|ciphertext).
 * The key is derived per purpose from server key material and is never stored.
 * Fails closed: without at least 32 characters of key material nothing is
 * sealed or opened, so a misconfigured server cannot store plaintext tokens.
 */
const LABEL = "tenderhub/social-credentials/v1";

function deriveKey(material: string): Buffer {
  return createHmac("sha256", material).update(LABEL).digest();
}

function candidateKeys(): Buffer[] {
  // Connected social credentials must never be decryptable with an unrelated
  // application secret. A rotation of the dedicated key is an explicit
  // reconnect event, not a silent fallback to another secret.
  const materials = [CONFIG.SOCIAL_TOKEN_KEY];
  const keys: Buffer[] = [];
  const seen = new Set<string>();
  for (const mat of materials) {
    if (mat && mat.length >= 32 && !seen.has(mat)) {
      seen.add(mat);
      keys.push(deriveKey(mat));
    }
  }
  return keys;
}

function key(): Buffer {
  const material = CONFIG.SOCIAL_TOKEN_KEY;
  if (!material || material.length < 32) {
    throw new Error("Dedicated social token encryption key is not configured (SOCIAL_TOKEN_KEY, 32+ characters required).");
  }
  return deriveKey(material);
}

export function seal(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return "v1:" + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

export function open(sealed: string | null | undefined): string | null {
  if (!sealed) return null;
  if (!sealed.startsWith("v1:")) throw new Error("Unrecognised sealed token format.");
  const raw = Buffer.from(sealed.slice(3), "base64");
  if (raw.length < 29) throw new Error("Sealed token is truncated.");

  const iv = raw.subarray(0, 12);
  const authTag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);

  const keys = candidateKeys();
  if (keys.length === 0) {
    throw new Error("Dedicated social token encryption key is not configured (SOCIAL_TOKEN_KEY, 32+ characters required).");
  }

  for (const k of keys) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", k, iv);
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch {
      // Continue trying next candidate key
    }
  }

  throw new Error("Stored social token cannot be decrypted with the current key. Reconnect the account.");
}

/** Last characters only, for display. */
export function hint(token: string): string {
  return token.length > 8 ? `…${token.slice(-4)}` : "…";
}
