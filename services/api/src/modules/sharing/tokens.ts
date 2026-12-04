import jwt from "jsonwebtoken";
import { env } from "../../config/env.js";
import { randomBytes, randomInt, createHash } from "node:crypto";

// Same high-entropy, hashed-at-rest shape as every other single-purpose
// token in this app (RefreshToken, ApprovalToken).
export function generateShareToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("hex");
  return { token, tokenHash: hashShareToken(token) };
}

export function hashShareToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// A 6-digit OTP is low-entropy by design (a human has to read and type
// it), so it's hashed with bcrypt (slow, brute-force-resistant) via
// modules/identity/password.ts rather than the fast sha256 used for the
// high-entropy share token itself.
export function generateOtpCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

// Issued to a recipient once they have cleared the OTP, so a follow-up
// request (the PDF download) can prove it without re-entering the code.
// Short-lived, bound to one share, and purpose-tagged so it can never be
// mistaken for a user access token (same discriminator pattern as
// modules/identity/tokens.ts). Shares without an OTP don't need one — the
// link token alone is their credential, for the PDF as for the page.
const SHARE_VIEW_TTL_SECONDS = 15 * 60;

export function signShareViewToken(shareId: string): string {
  if (!env.jwtSecretKey) throw new Error("JWT_SECRET_KEY is not configured");
  return jwt.sign({ sub: shareId, purpose: "share_view" }, env.jwtSecretKey, {
    algorithm: "HS256",
    expiresIn: SHARE_VIEW_TTL_SECONDS,
  });
}

export function verifyShareViewToken(token: string, shareId: string): boolean {
  if (!env.jwtSecretKey) throw new Error("JWT_SECRET_KEY is not configured");
  try {
    const claims = jwt.verify(token, env.jwtSecretKey, { algorithms: ["HS256"] }) as { sub?: string; purpose?: string };
    return claims.purpose === "share_view" && claims.sub === shareId;
  } catch {
    return false;
  }
}
