/**
 * Identity & Access bounded context.
 *
 * Owns: user accounts, authentication, MFA, roles, organisation membership.
 * Does not own: clinical credentials or scope (see modules/passport, modules/scope).
 *
 * See docs/spec/01-technical-architecture-data-model-v0.2.docx §4, §33.
 *
 * Status: password auth + short-lived JWT access tokens + rotating opaque
 * refresh tokens, and coarse RBAC via OrganisationMembership (§24).
 *
 * TOTP MFA is fully wired: POST /v1/auth/mfa/enroll (issues a secret + QR
 * code), /confirm (a live code flips User.mfaEnabled and issues one-time
 * backup codes, shown exactly once), /disable (step-up: needs a current
 * code, not just an active session). When MFA is on, POST /v1/auth/login
 * returns a short-lived, single-purpose mfaChallengeToken instead of real
 * session tokens (see tokens.ts's purpose discriminator, which stops that
 * token from ever being usable as a real access token) — POST
 * /v1/auth/mfa/login exchanges it plus a TOTP or backup code for the
 * actual session. mfaSecret is encrypted at rest (see below).
 *
 * Account protection (routes.ts, lockout.ts, app.ts):
 * - Per-IP rate limits on every endpoint that accepts a credential, OTP or
 *   one-time token (login, MFA login, refresh, register, password change,
 *   reset request/confirm, invite accept; share unlock and timesheet
 *   approval in their own modules). In-memory, per replica: with N
 *   replicas the ceiling is N× the declared figure. A shared store (e.g.
 *   Redis) would make it exact — documented gap.
 * - Account lockout: five consecutive failed password or MFA-code attempts
 *   lock the account for fifteen minutes. The lock is temporary and
 *   self-clearing (a permanent lock would be a denial-of-service lever),
 *   it is invisible in the response (same generic 401), and it is
 *   recorded as auth.lockout. The share OTP has its own bound: five wrong
 *   codes revoke the share.
 * - Refresh-token reuse detection: an already-rotated token presented
 *   again revokes every session of that user (auth.refresh.reuse).
 * - POST /v1/auth/logout-all ends every session; POST /v1/auth/password
 *   (step-up: current password required) changes it and revokes every
 *   other session.
 * - Password reset: POST /v1/auth/password-reset/request always answers
 *   202 and only ever delivers the link by email (never in the response);
 *   /confirm consumes the one-time token, sets the password and revokes
 *   all sessions. A reset never bypasses MFA.
 * - Staff provisioning issues an invite link (AccountToken STAFF_INVITE,
 *   7 days) instead of a temporary password; the invitee sets their own
 *   password at POST /v1/auth/invite/accept. The link is emailed when a
 *   provider is configured and returned once in the provisioning response
 *   either way, so the admin can relay it — the notification is never
 *   load-bearing.
 *
 * Sessions (session.ts): browsers hold the refresh token only in an
 * httpOnly, Secure, SameSite=None cookie scoped to /v1/auth, and the
 * access token in memory; nothing session-bearing is in localStorage.
 * Cookie-based refresh and logout require the X-Requested-With header
 * (CSRF: a cross-site form cannot send it, and a cross-site fetch that
 * does is preflighted and refused by CORS). Non-browser clients opt into
 * body transport with { sessionTransport: "body" }.
 *
 * TOTP secrets are encrypted at rest (mfa-crypto.ts): AES-256-GCM under
 * MFA_ENCRYPTION_KEY, with a start-up sweep for any legacy plaintext and
 * fail-closed behaviour when no key is configured.
 *
 * Remaining documented gaps: rate limits are per replica; the encryption
 * key is a Container App secret rather than a Key Vault-wrapped DEK, so
 * rotating it means re-encrypting every secret under the new key.
 */
import type { FastifyInstance } from "fastify";
import { registerAuth } from "./auth.js";
import { registerIdentityRoutes } from "./routes.js";

export function registerIdentityModule(app: FastifyInstance) {
  registerAuth(app);
  registerIdentityRoutes(app);
}

export type { AuthenticatedUser } from "./auth.js";
