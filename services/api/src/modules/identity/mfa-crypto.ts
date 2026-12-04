import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { env } from "../../config/env.js";

/**
 * TOTP secrets at rest. A TOTP secret is a password-equivalent (anyone
 * holding it can mint valid codes), so it is envelope-encrypted with
 * AES-256-GCM under a key the database never sees: MFA_ENCRYPTION_KEY,
 * a 32-byte hex value held as a Container App secret, never in source.
 *
 * Stored form: "enc:v1:<iv>:<tag>:<ciphertext>" (base64 fields). A value
 * without the prefix is a legacy plaintext secret; it is read as-is and
 * re-encrypted on the next use and by the start-up sweep below.
 *
 * Fail closed: with no key configured, enrolment is refused and an
 * encrypted secret cannot be read, so MFA sign-in reports "unavailable"
 * rather than quietly accepting any code or storing plaintext.
 */
const PREFIX = "enc:v1:";

export class MfaKeyUnavailableError extends Error {
  constructor() {
    super("MFA_ENCRYPTION_KEY is not configured");
  }
}

function keyOrNull(): Buffer | null {
  if (!env.mfaEncryptionKey) return null;
  const key = Buffer.from(env.mfaEncryptionKey, "hex");
  if (key.length !== 32) throw new Error("MFA_ENCRYPTION_KEY must be 64 hex characters (32 bytes)");
  return key;
}

export function mfaKeyConfigured(): boolean {
  return keyOrNull() !== null;
}

export function isEncryptedMfaSecret(stored: string): boolean {
  return stored.startsWith(PREFIX);
}

export function encryptMfaSecret(plain: string): string {
  const key = keyOrNull();
  if (!key) throw new MfaKeyUnavailableError();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + [iv, tag, ciphertext].map((b) => b.toString("base64")).join(":");
}

export function decryptMfaSecret(stored: string): string {
  if (!isEncryptedMfaSecret(stored)) return stored;
  const key = keyOrNull();
  if (!key) throw new MfaKeyUnavailableError();
  const [iv, tag, ciphertext] = stored.slice(PREFIX.length).split(":").map((s) => Buffer.from(s, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

// One-off sweep at start-up: every plaintext secret becomes encrypted.
// Idempotent, and a no-op without a key (logged by the caller).
export async function encryptLegacyMfaSecrets(prisma: PrismaClient): Promise<number> {
  if (!mfaKeyConfigured()) return 0;
  const users = await prisma.user.findMany({ where: { mfaSecret: { not: null } }, select: { id: true, mfaSecret: true } });
  let n = 0;
  for (const u of users) {
    if (u.mfaSecret && !isEncryptedMfaSecret(u.mfaSecret)) {
      await prisma.user.update({ where: { id: u.id }, data: { mfaSecret: encryptMfaSecret(u.mfaSecret) } });
      n++;
    }
  }
  return n;
}
