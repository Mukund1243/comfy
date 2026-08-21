import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

/**
 * Authenticated encryption for user records.
 *
 * User records hold a password hash and the account's ComfyUI Cloud API key.
 * They live in the same Vercel Blob store as the generated media, which must be
 * public so <img> and <video> can load from it directly, and blob pathnames are
 * derived from the user id that the client already knows. Encrypting the body
 * means a leaked pathname exposes ciphertext instead of credentials.
 *
 * USER_ENCRYPTION_KEY is deliberately separate from SESSION_SECRET: rotating the
 * session secret only signs everyone out, while rotating this key makes existing
 * accounts unreadable and would require re-encrypting every record first.
 */
const ALGORITHM = "aes-256-gcm";
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const SALT = "comfy-user-record-v1";
const PREFIX = "enc.v1.";

let cachedKey = null;

function deriveKey() {
  if (cachedKey) return cachedKey;
  const secret = process.env.USER_ENCRYPTION_KEY?.trim();
  if (!secret) throw new Error("USER_ENCRYPTION_KEY is not set.");
  cachedKey = scryptSync(secret, SALT, KEY_LENGTH);
  return cachedKey;
}

export function isEncryptionConfigured() {
  return Boolean(process.env.USER_ENCRYPTION_KEY?.trim());
}

export function seal(value) {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, deriveKey(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64url")}.${tag.toString("base64url")}.${body.toString("base64url")}`;
}

/** Returns null on any tampering, truncation, or wrong key. */
export function open(payload) {
  if (typeof payload !== "string" || !payload.startsWith(PREFIX)) return null;
  const [ivPart, tagPart, bodyPart] = payload.slice(PREFIX.length).split(".");
  if (!ivPart || !tagPart || !bodyPart) return null;

  try {
    const decipher = createDecipheriv(ALGORITHM, deriveKey(), Buffer.from(ivPart, "base64url"));
    decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(bodyPart, "base64url")),
      decipher.final(),
    ]);
    return JSON.parse(plain.toString("utf8"));
  } catch {
    return null;
  }
}
