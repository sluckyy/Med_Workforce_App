import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { randomBytes } from "node:crypto";
import { prisma } from "../../prisma.js";
import { env } from "../../config/env.js";
import { recordAuditEvent } from "../audit/index.js";
import { notifyInBackground } from "../notifications/index.js";
import { resolveRepresentedProposals } from "../commercial/routes.js";
import { hashPassword, verifyPassword } from "./password.js";
import { clearAuthFailures, isTemporarilyLocked, recordAuthFailure } from "./lockout.js";
import { clearRefreshCookie, CSRF_HEADER, deliverSession, REFRESH_COOKIE, refreshCookieOptions } from "./session.js";
import { decryptMfaSecret, encryptMfaSecret, isEncryptedMfaSecret, mfaKeyConfigured, MfaKeyUnavailableError } from "./mfa-crypto.js";
import {
  generateAccountToken,
  generateRefreshToken,
  hashAccountToken,
  hashRefreshToken,
  PASSWORD_RESET_TTL_MS,
  REFRESH_TOKEN_TTL_MS,
  signAccessToken,
  signMfaChallengeToken,
  STAFF_INVITE_TTL_MS,
  verifyMfaChallengeToken,
} from "./tokens.js";
import {
  consumeBackupCode,
  generateBackupCodes,
  generateTotpSecret,
  hashBackupCodes,
  totpQrCodeDataUrl,
  verifyTotpCode,
} from "./mfa.js";

const PASSWORD_MIN_LENGTH = 12;

const registerBody = z.object({
  email: z.string().email(),
  password: z.string().min(PASSWORD_MIN_LENGTH),
  displayName: z.string().min(1),
  legalName: z.string().min(1).optional(),
});

const loginBody = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

// refreshToken is optional: browsers present it in the cookie instead
// (modules/identity/session.ts).
const refreshBody = z.object({
  refreshToken: z.string().min(1).optional(),
});

const addMemberBody = z.object({
  email: z.string().email(),
  displayName: z.string().min(1),
  role: z.enum([
    "MEDICAL_WORKFORCE",
    "CREDENTIAL_OFFICER",
    "SCOPE_APPROVER",
    "AGENCY_USER",
    "SITE_LEADER",
    "PROCUREMENT",
    "FINANCE",
    "STATE_ANALYST",
    "PLATFORM_SECURITY_ADMIN",
  ]),
});

async function issueSession(userId: string, practitionerId: string | null) {
  const accessToken = signAccessToken({ sub: userId, practitionerId });
  const { token: refreshToken, tokenHash } = generateRefreshToken();
  await prisma.refreshToken.create({
    data: {
      userId,
      tokenHash,
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    },
  });
  return { accessToken, refreshToken };
}

// Per-IP limits for the credential-bearing endpoints. @fastify/rate-limit
// is registered in app.ts with global: false, so only routes that opt in
// here are limited; everything else relies on authentication. Counts live
// in process memory, per replica — see the identity module doc for what
// that does and doesn't bound. Account-level lockout (lockout.ts) is the
// cross-source complement.
// 30/minute: a whole hospital typically shares one egress address, so a
// per-IP figure has to leave room for a shift change's worth of genuine
// sign-ins; the per-account lockout, not this, is what stops a guess
// attack against any one account.
const AUTH_RATE_LIMIT = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };
const RESET_RATE_LIMIT = { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } };

type RevokeReason = "logout" | "logout_all" | "password_change" | "password_reset" | "reuse";

async function revokeAllRefreshTokens(userId: string, reason: RevokeReason) {
  await prisma.refreshToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
}

// A placeholder nobody knows: an invited staff member has no password until
// they accept the invite. Random, hashed, never disclosed.
async function unusablePasswordHash() {
  return hashPassword(randomBytes(32).toString("hex"));
}

export function registerIdentityRoutes(app: FastifyInstance) {
  // Doctor self-registration. Staff accounts are provisioned by an existing
  // PLATFORM_SECURITY_ADMIN via POST /v1/organisations/:organisationId/members
  // instead — see that handler for why self-serve is deliberately not
  // offered for organisation roles.
  app.post("/v1/auth/register", AUTH_RATE_LIMIT, async (request, reply) => {
    const parsed = registerBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }
    const { email, password, displayName, legalName } = parsed.data;

    const passwordHash = await hashPassword(password);

    try {
      const { user, practitioner } = await prisma.$transaction(async (tx) => {
        const practitioner = await tx.practitioner.create({
          data: { email, displayName, legalName },
        });
        const user = await tx.user.create({
          data: { email, passwordHash, practitionerId: practitioner.id },
        });
        return { user, practitioner };
      });

      await recordAuditEvent(prisma, {
        eventType: "auth.register",
        actorId: user.id,
        resourceType: "User",
        resourceId: user.id,
        outcome: "success",
      });
      // An agency may already have put this person forward by email; those
      // proposals become real candidacies now (modules/commercial). Never
      // load-bearing for registration itself.
      try {
        await resolveRepresentedProposals(prisma, practitioner);
      } catch (err) {
        request.log.error(err, "resolving represented agency proposals failed");
      }

      const session = await issueSession(user.id, practitioner.id);
      reply.code(201).send({
        user: { id: user.id, email: user.email, practitionerId: practitioner.id },
        ...deliverSession(request, reply, session),
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        reply.code(409).send({ error: "An account with that email already exists" });
        return;
      }
      throw err;
    }
  });

  app.post("/v1/auth/login", AUTH_RATE_LIMIT, async (request, reply) => {
    const parsed = loginBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }
    const { email, password } = parsed.data;

    const user = await prisma.user.findUnique({ where: { email } });
    // The password is still checked while locked (same work either way),
    // but a correct password during a lock counts as a failure: the lock
    // would be pointless if the right guess ended it.
    const locked = user ? isTemporarilyLocked(user) : false;
    const passwordOk = user ? await verifyPassword(password, user.passwordHash) : false;

    if (!user || !passwordOk || user.status !== "ACTIVE" || locked) {
      const lockedNow =
        user && !locked && user.status === "ACTIVE" ? await recordAuthFailure(prisma, user.id) : false;
      await recordAuditEvent(prisma, {
        eventType: "auth.login",
        actorId: user?.id,
        outcome: "failure",
        metadata: { email, ...(locked ? { reason: "locked" } : {}), ...(lockedNow ? { lockedAccount: true } : {}) },
      });
      if (lockedNow) {
        await recordAuditEvent(prisma, {
          eventType: "auth.lockout",
          actorId: user!.id,
          resourceType: "User",
          resourceId: user!.id,
          outcome: "success",
        });
      }
      // Deliberately generic: never tell the caller whether the email
      // exists, the password was wrong, the account is disabled, or it is
      // temporarily locked.
      reply.code(401).send({ error: "Invalid credentials" });
      return;
    }

    if (user.mfaEnabled) {
      // Correct password, but no session yet — the challenge token proves
      // "password was correct" without granting any access until
      // /v1/auth/mfa/login also succeeds.
      await recordAuditEvent(prisma, {
        eventType: "auth.login",
        actorId: user.id,
        outcome: "mfa_challenge",
      });
      reply.send({ mfaRequired: true, mfaChallengeToken: signMfaChallengeToken(user.id) });
      return;
    }

    await clearAuthFailures(prisma, user.id);
    await recordAuditEvent(prisma, {
      eventType: "auth.login",
      actorId: user.id,
      outcome: "success",
    });

    const session = await issueSession(user.id, user.practitionerId);
    reply.send({
      user: { id: user.id, email: user.email, practitionerId: user.practitionerId },
      ...deliverSession(request, reply, session),
    });
  });

  const mfaLoginBody = z.object({
    mfaChallengeToken: z.string().min(1),
    code: z.string().min(1),
  });

  app.post("/v1/auth/mfa/login", AUTH_RATE_LIMIT, async (request, reply) => {
    const parsed = mfaLoginBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }

    let userId: string;
    try {
      userId = verifyMfaChallengeToken(parsed.data.mfaChallengeToken).sub;
    } catch {
      reply.code(401).send({ error: "Invalid or expired MFA challenge" });
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.mfaEnabled || !user.mfaSecret || user.status !== "ACTIVE" || isTemporarilyLocked(user)) {
      reply.code(401).send({ error: "Invalid or expired MFA challenge" });
      return;
    }

    let mfaSecret: string;
    try {
      mfaSecret = decryptMfaSecret(user.mfaSecret);
    } catch (err) {
      if (err instanceof MfaKeyUnavailableError) {
        reply.code(503).send({ error: "Two-factor verification is temporarily unavailable" });
        return;
      }
      throw err;
    }
    const codeOk = await verifyTotpCode(parsed.data.code, mfaSecret);
    let remainingBackupCodes: string[] | null = null;
    if (!codeOk) {
      const hashedCodes = (user.mfaBackupCodesHashed as string[] | null) ?? [];
      remainingBackupCodes = await consumeBackupCode(parsed.data.code, hashedCodes);
    }

    if (!codeOk && !remainingBackupCodes) {
      // MFA code guesses count against the same lockout as passwords: a
      // 6-digit TOTP has only a million values, so an unbounded guess rate
      // would make the second factor the weaker one.
      const lockedNow = await recordAuthFailure(prisma, user.id);
      await recordAuditEvent(prisma, {
        eventType: "auth.mfa.verify",
        actorId: user.id,
        outcome: "failure",
        metadata: lockedNow ? { lockedAccount: true } : undefined,
      });
      if (lockedNow) {
        await recordAuditEvent(prisma, {
          eventType: "auth.lockout",
          actorId: user.id,
          resourceType: "User",
          resourceId: user.id,
          outcome: "success",
        });
      }
      reply.code(401).send({ error: "Invalid code" });
      return;
    }

    await clearAuthFailures(prisma, user.id);
    if (remainingBackupCodes) {
      await prisma.user.update({ where: { id: user.id }, data: { mfaBackupCodesHashed: remainingBackupCodes } });
    }
    // Lazy upgrade of a legacy plaintext secret (the start-up sweep does the
    // same for every account; this covers one enrolled between sweeps).
    if (!isEncryptedMfaSecret(user.mfaSecret) && mfaKeyConfigured()) {
      await prisma.user.update({ where: { id: user.id }, data: { mfaSecret: encryptMfaSecret(mfaSecret) } });
    }
    await recordAuditEvent(prisma, {
      eventType: "auth.mfa.verify",
      actorId: user.id,
      outcome: "success",
      metadata: { method: codeOk ? "totp" : "backup_code" },
    });
    await recordAuditEvent(prisma, {
      eventType: "auth.login",
      actorId: user.id,
      outcome: "success",
      metadata: { mfa: true },
    });

    const session = await issueSession(user.id, user.practitionerId);
    reply.send({
      user: { id: user.id, email: user.email, practitionerId: user.practitionerId },
      ...deliverSession(request, reply, session),
      // Surfaced so the client can nudge the user to re-enroll once
      // they're running low — losing every backup code with an
      // inaccessible authenticator is a permanent lockout.
      remainingBackupCodes: remainingBackupCodes?.length,
    });
  });

  app.post("/v1/auth/refresh", AUTH_RATE_LIMIT, async (request, reply) => {
    const parsed = refreshBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }
    const fromCookie = !parsed.data.refreshToken;
    const presented = parsed.data.refreshToken ?? request.cookies[REFRESH_COOKIE];
    if (!presented) {
      reply.code(401).send({ error: "Invalid or expired refresh token" });
      return;
    }
    if (fromCookie && !request.headers[CSRF_HEADER]) {
      // See session.ts: the header is what a cross-site form cannot send.
      reply.code(403).send({ error: "Missing X-Requested-With header" });
      return;
    }
    const tokenHash = hashRefreshToken(presented);
    const existing = await prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    if (existing?.revokedAt && existing.revokedReason === "rotated" && existing.expiresAt > new Date()) {
      // Reuse detection. Every refresh rotates, so an already-rotated token
      // presented again means two parties hold it: the legitimate client
      // and whoever copied it. There is no way to tell which one this is,
      // so every session of the user is ended and both must sign in again.
      // Explicit sign-out also revokes, so a stale tab retrying after
      // logout trips this too — one extra sign-in, against a stolen token
      // being worth nothing once the owner has used theirs.
      await revokeAllRefreshTokens(existing.userId, "reuse");
      await recordAuditEvent(prisma, {
        eventType: "auth.refresh.reuse",
        actorId: existing.userId,
        resourceType: "User",
        resourceId: existing.userId,
        outcome: "failure",
        metadata: { revokedAllSessions: true },
      });
      reply.code(401).send({ error: "Invalid or expired refresh token" });
      return;
    }

    if (
      !existing ||
      existing.revokedAt ||
      existing.expiresAt < new Date() ||
      existing.user.status !== "ACTIVE"
    ) {
      reply.code(401).send({ error: "Invalid or expired refresh token" });
      return;
    }

    // Rotate: revoke the presented token and issue a fresh pair, so a
    // stolen-but-already-used refresh token stops working (reuse detection).
    await prisma.refreshToken.update({
      where: { id: existing.id },
      data: { revokedAt: new Date(), revokedReason: "rotated" },
    });

    const session = await issueSession(existing.user.id, existing.user.practitionerId);
    if (fromCookie) {
      reply.setCookie(REFRESH_COOKIE, session.refreshToken, refreshCookieOptions());
      reply.send({ accessToken: session.accessToken });
      return;
    }
    reply.send(session);
  });

  app.post(
    "/v1/auth/logout",
    { preHandler: app.authenticate },
    async (request, reply) => {
      const parsed = refreshBody.safeParse(request.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
        return;
      }

      const presented = parsed.data.refreshToken ?? request.cookies[REFRESH_COOKIE];
      if (presented) {
        await prisma.refreshToken.updateMany({
          where: { tokenHash: hashRefreshToken(presented), userId: request.authUser!.id, revokedAt: null },
          data: { revokedAt: new Date(), revokedReason: "logout" },
        });
      }
      clearRefreshCookie(reply);

      await recordAuditEvent(prisma, {
        eventType: "auth.logout",
        actorId: request.authUser!.id,
        outcome: "success",
      });

      reply.code(204).send();
    },
  );

  // Ends every session of the caller — the "I left myself signed in on a
  // ward computer" control. The current access token stays valid until it
  // expires (at most 15 minutes), after which no refresh token exists to
  // renew it; the client clears its own copy immediately.
  app.post("/v1/auth/logout-all", { preHandler: app.authenticate }, async (request, reply) => {
    await revokeAllRefreshTokens(request.authUser!.id, "logout_all");
    clearRefreshCookie(reply);
    await recordAuditEvent(prisma, {
      eventType: "auth.logout_all",
      actorId: request.authUser!.id,
      outcome: "success",
    });
    reply.code(204).send();
  });

  const changePasswordBody = z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(PASSWORD_MIN_LENGTH),
  });
  // Step-up: a live session is not enough to change the password, the
  // current one must be presented too, so a hijacked tab can't lock the
  // owner out. Every other session is revoked on success; the caller gets
  // a fresh pair so they stay signed in.
  app.post("/v1/auth/password", { preHandler: app.authenticate, ...AUTH_RATE_LIMIT }, async (request, reply) => {
    const parsed = changePasswordBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }
    const user = await prisma.user.findUniqueOrThrow({ where: { id: request.authUser!.id } });
    if (!(await verifyPassword(parsed.data.currentPassword, user.passwordHash))) {
      const lockedNow = await recordAuthFailure(prisma, user.id);
      await recordAuditEvent(prisma, {
        eventType: "auth.password.change",
        actorId: user.id,
        outcome: "failure",
        metadata: lockedNow ? { lockedAccount: true } : undefined,
      });
      reply.code(401).send({ error: "Current password is incorrect" });
      return;
    }
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await hashPassword(parsed.data.newPassword), failedLoginCount: 0, lockedUntil: null },
    });
    await revokeAllRefreshTokens(user.id, "password_change");
    await recordAuditEvent(prisma, {
      eventType: "auth.password.change",
      actorId: user.id,
      resourceType: "User",
      resourceId: user.id,
      outcome: "success",
      metadata: { revokedOtherSessions: true },
    });
    reply.send(deliverSession(request, reply, await issueSession(user.id, user.practitionerId)));
  });

  // -------------------------------------------------------------------
  // Password reset. The request always answers 202 whether or not the
  // address is known, so it is not an account oracle; the link is only
  // ever delivered by email (never in the response), because anyone who
  // can call this endpoint could otherwise reset anyone's password. With
  // no email provider configured the send is audited as skipped and
  // nothing else happens — an unconfigured reset is a visible gap, not a
  // bypass.
  // -------------------------------------------------------------------
  app.post("/v1/auth/password-reset/request", RESET_RATE_LIMIT, async (request, reply) => {
    const parsed = z.object({ email: z.string().email() }).safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }
    const user = await prisma.user.findUnique({ where: { email: parsed.data.email } });
    if (user && user.status === "ACTIVE") {
      // Outstanding reset links are superseded: only the newest works.
      await prisma.accountToken.updateMany({
        where: { userId: user.id, purpose: "PASSWORD_RESET", usedAt: null },
        data: { usedAt: new Date() },
      });
      const { token, tokenHash } = generateAccountToken();
      const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
      await prisma.accountToken.create({
        data: { userId: user.id, purpose: "PASSWORD_RESET", tokenHash, expiresAt },
      });
      await recordAuditEvent(prisma, {
        eventType: "auth.password.reset_requested",
        actorId: user.id,
        resourceType: "User",
        resourceId: user.id,
        outcome: "success",
      });
      const base = user.practitionerId ? env.doctorWebUrl : env.hospitalWebUrl;
      if (base) {
        notifyInBackground(prisma, {
          to: user.email,
          subject: "Reset your Medical Workforce Passport password",
          body: `Someone asked to reset the password for this account. If that was you, choose a new password here (link expires ${expiresAt.toLocaleString("en-AU")}):\n${base}/reset-password/${token}\n\nIf it wasn't you, ignore this email — nothing changes until the link is used.`,
          resourceType: "User",
          resourceId: user.id,
          actorId: user.id,
        });
      }
    } else {
      await recordAuditEvent(prisma, {
        eventType: "auth.password.reset_requested",
        outcome: "failure",
        metadata: { email: parsed.data.email, reason: "no active account" },
      });
    }
    reply.code(202).send({ accepted: true });
  });

  const resetConfirmBody = z.object({
    token: z.string().min(1),
    newPassword: z.string().min(PASSWORD_MIN_LENGTH),
  });
  app.post("/v1/auth/password-reset/confirm", RESET_RATE_LIMIT, async (request, reply) => {
    const parsed = resetConfirmBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }
    const record = await prisma.accountToken.findUnique({
      where: { tokenHash: hashAccountToken(parsed.data.token) },
      include: { user: true },
    });
    if (
      !record ||
      record.purpose !== "PASSWORD_RESET" ||
      record.usedAt ||
      record.expiresAt < new Date() ||
      record.user.status !== "ACTIVE"
    ) {
      reply.code(401).send({ error: "This reset link is invalid or has expired" });
      return;
    }
    const passwordHash = await hashPassword(parsed.data.newPassword);
    await prisma.$transaction([
      prisma.accountToken.update({ where: { id: record.id }, data: { usedAt: new Date() } }),
      prisma.user.update({
        where: { id: record.userId },
        data: { passwordHash, failedLoginCount: 0, lockedUntil: null },
      }),
      prisma.refreshToken.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: "password_reset" },
      }),
    ]);
    await recordAuditEvent(prisma, {
      eventType: "auth.password.reset",
      actorId: record.userId,
      resourceType: "User",
      resourceId: record.userId,
      outcome: "success",
      metadata: { revokedAllSessions: true },
    });
    // No session is issued here: the user signs in with the new password
    // (and their second factor, if enrolled — a reset never bypasses MFA).
    reply.code(204).send();
  });

  // -------------------------------------------------------------------
  // Staff invite acceptance: the counterpart of POST
  // /v1/organisations/:organisationId/members below. The invitee chooses
  // their own password, so no human ever knows anyone else's.
  // -------------------------------------------------------------------
  app.get("/v1/auth/invite/:token", RESET_RATE_LIMIT, async (request, reply) => {
    const { token } = request.params as { token: string };
    const record = await prisma.accountToken.findUnique({
      where: { tokenHash: hashAccountToken(token) },
      include: { user: { include: { memberships: { include: { organisation: true } } } } },
    });
    if (!record || record.purpose !== "STAFF_INVITE" || record.usedAt || record.expiresAt < new Date()) {
      reply.code(404).send({ error: "This invite link is invalid, used, or has expired" });
      return;
    }
    reply.send({
      email: record.user.email,
      displayName: record.user.displayName,
      organisations: record.user.memberships.map((m) => ({ name: m.organisation.name, role: m.role })),
      expiresAt: record.expiresAt,
    });
  });

  const acceptInviteBody = z.object({
    token: z.string().min(1),
    password: z.string().min(PASSWORD_MIN_LENGTH),
  });
  app.post("/v1/auth/invite/accept", RESET_RATE_LIMIT, async (request, reply) => {
    const parsed = acceptInviteBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }
    const record = await prisma.accountToken.findUnique({
      where: { tokenHash: hashAccountToken(parsed.data.token) },
      include: { user: true },
    });
    if (
      !record ||
      record.purpose !== "STAFF_INVITE" ||
      record.usedAt ||
      record.expiresAt < new Date() ||
      record.user.status !== "ACTIVE"
    ) {
      reply.code(401).send({ error: "This invite link is invalid, used, or has expired" });
      return;
    }
    const passwordHash = await hashPassword(parsed.data.password);
    await prisma.$transaction([
      prisma.accountToken.update({ where: { id: record.id }, data: { usedAt: new Date() } }),
      prisma.user.update({ where: { id: record.userId }, data: { passwordHash, lastLoginAt: new Date() } }),
    ]);
    await recordAuditEvent(prisma, {
      eventType: "identity.invite.accept",
      actorId: record.userId,
      resourceType: "User",
      resourceId: record.userId,
      outcome: "success",
    });
    const session = await issueSession(record.userId, record.user.practitionerId);
    reply.send({
      user: { id: record.userId, email: record.user.email, practitionerId: record.user.practitionerId },
      ...deliverSession(request, reply, session),
    });
  });

  app.get("/v1/auth/me", { preHandler: app.authenticate }, async (request, reply) => {
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: request.authUser!.id },
      include: {
        memberships: { where: { status: "ACTIVE" }, include: { organisation: true } },
      },
    });
    reply.send({
      id: user.id,
      email: user.email,
      status: user.status,
      mfaEnabled: user.mfaEnabled,
      displayName: user.displayName,
      practitionerId: user.practitionerId,
      // Embedding the organisation name here (rather than requiring a
      // separate "list my organisations" call) is what lets a multi-org
      // staff member's Dashboard show real names instead of raw ids.
      memberships: user.memberships.map((m) => ({
        organisationId: m.organisationId,
        organisationName: m.organisation.name,
        role: m.role,
      })),
    });
  });

  const mfaCodeBody = z.object({ code: z.string().min(1) });

  app.post("/v1/auth/mfa/enroll", { preHandler: app.authenticate }, async (request, reply) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: request.authUser!.id } });
    if (user.mfaEnabled) {
      reply.code(409).send({ error: "MFA is already enabled — disable it first to re-enroll" });
      return;
    }

    // Generating a fresh secret discards any prior unconfirmed enrollment
    // attempt, which is fine: mfaEnabled only flips true once /confirm
    // succeeds, so an abandoned enrollment never granted anything.
    const secret = generateTotpSecret();
    let stored: string;
    try {
      stored = encryptMfaSecret(secret);
    } catch (err) {
      if (err instanceof MfaKeyUnavailableError) {
        reply.code(503).send({ error: "Two-factor authentication is not available: no encryption key is configured" });
        return;
      }
      throw err;
    }
    await prisma.user.update({ where: { id: user.id }, data: { mfaSecret: stored } });
    reply.send({ secret, qrCodeDataUrl: await totpQrCodeDataUrl(user.email, secret) });
  });

  app.post("/v1/auth/mfa/confirm", { preHandler: app.authenticate }, async (request, reply) => {
    const parsed = mfaCodeBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }
    const user = await prisma.user.findUniqueOrThrow({ where: { id: request.authUser!.id } });
    if (user.mfaEnabled) {
      reply.code(409).send({ error: "MFA is already enabled" });
      return;
    }
    if (!user.mfaSecret) {
      reply.code(409).send({ error: "Call /v1/auth/mfa/enroll first" });
      return;
    }
    if (!(await verifyTotpCode(parsed.data.code, decryptMfaSecret(user.mfaSecret)))) {
      await recordAuditEvent(prisma, {
        eventType: "auth.mfa.enable",
        actorId: user.id,
        outcome: "failure",
      });
      reply.code(401).send({ error: "Invalid code" });
      return;
    }

    const backupCodes = generateBackupCodes();
    await prisma.user.update({
      where: { id: user.id },
      data: { mfaEnabled: true, mfaBackupCodesHashed: await hashBackupCodes(backupCodes) },
    });
    await recordAuditEvent(prisma, {
      eventType: "auth.mfa.enable",
      actorId: user.id,
      outcome: "success",
    });

    // The only time these plaintext codes ever leave the server — store
    // them somewhere safe, the response won't include them again.
    reply.send({ backupCodes });
  });

  app.post("/v1/auth/mfa/disable", { preHandler: app.authenticate }, async (request, reply) => {
    const parsed = mfaCodeBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }
    const user = await prisma.user.findUniqueOrThrow({ where: { id: request.authUser!.id } });
    if (!user.mfaEnabled || !user.mfaSecret) {
      reply.code(409).send({ error: "MFA is not enabled" });
      return;
    }

    // Disabling MFA is itself step-up sensitive — being logged in isn't
    // enough; a current code (or a backup code) must also be presented,
    // same bar as verifying at login.
    const codeOk = await verifyTotpCode(parsed.data.code, decryptMfaSecret(user.mfaSecret));
    const hashedCodes = (user.mfaBackupCodesHashed as string[] | null) ?? [];
    const backupOk = codeOk ? null : await consumeBackupCode(parsed.data.code, hashedCodes);
    if (!codeOk && !backupOk) {
      await recordAuditEvent(prisma, {
        eventType: "auth.mfa.disable",
        actorId: user.id,
        outcome: "failure",
      });
      reply.code(401).send({ error: "Invalid code" });
      return;
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { mfaEnabled: false, mfaSecret: null, mfaBackupCodesHashed: Prisma.JsonNull },
    });
    await recordAuditEvent(prisma, {
      eventType: "auth.mfa.disable",
      actorId: user.id,
      outcome: "success",
    });
    reply.code(204).send();
  });

  // Staff provisioning is admin-gated rather than self-serve: an
  // OrganisationRole (unlike the Doctor persona) grants access to other
  // people's credential/scope/commercial data, so it must be an
  // affirmative act by an existing PLATFORM_SECURITY_ADMIN, matching §33's
  // "account recovery and identity-linking are high-risk workflows and
  // require explicit audit". A brand-new user gets an invite link —
  // emailed when a provider is configured, and returned once in the
  // response so the admin can relay it when not (the same never-load-
  // bearing rule as every other notification here); they choose their own
  // password at POST /v1/auth/invite/accept. An existing user just gains
  // the role.
  app.post(
    "/v1/organisations/:organisationId/members",
    { preHandler: [app.authenticate, app.requireOrgRole("PLATFORM_SECURITY_ADMIN")] },
    async (request, reply) => {
      const parsed = addMemberBody.safeParse(request.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
        return;
      }
      const { organisationId } = request.params as { organisationId: string };
      const { email, displayName, role } = parsed.data;

      const organisation = await prisma.organisation.findUnique({
        where: { id: organisationId },
      });
      if (!organisation) {
        reply.code(404).send({ error: "Organisation not found" });
        return;
      }

      const existingUser = await prisma.user.findUnique({ where: { email } });
      const user =
        existingUser ??
        (await prisma.user.create({ data: { email, passwordHash: await unusablePasswordHash(), displayName } }));

      try {
        const membership = await prisma.organisationMembership.create({
          data: { userId: user.id, organisationId, role },
        });

        let inviteToken: string | null = null;
        let inviteExpiresAt: Date | null = null;
        if (!existingUser) {
          const generated = generateAccountToken();
          inviteToken = generated.token;
          inviteExpiresAt = new Date(Date.now() + STAFF_INVITE_TTL_MS);
          await prisma.accountToken.create({
            data: { userId: user.id, purpose: "STAFF_INVITE", tokenHash: generated.tokenHash, expiresAt: inviteExpiresAt },
          });
          if (env.hospitalWebUrl) {
            notifyInBackground(prisma, {
              to: email,
              subject: `You have been invited to ${organisation.name} on the Medical Workforce Exchange`,
              body: `${displayName},\n\nAn administrator has given you the ${role.replaceAll("_", " ").toLowerCase()} role at ${organisation.name}. Choose your password and sign in here (link expires ${inviteExpiresAt.toLocaleString("en-AU")}):\n${env.hospitalWebUrl}/accept-invite/${inviteToken}`,
              resourceType: "OrganisationMembership",
              resourceId: membership.id,
              actorId: request.authUser!.id,
            });
          }
        }

        await recordAuditEvent(prisma, {
          eventType: "identity.membership.create",
          actorId: request.authUser!.id,
          actingOrgId: organisationId,
          resourceType: "OrganisationMembership",
          resourceId: membership.id,
          outcome: "success",
          metadata: { targetUserId: user.id, role, displayName, invited: !existingUser },
        });

        reply.code(201).send({
          userId: user.id,
          organisationId,
          role: membership.role,
          status: membership.status,
          invited: !existingUser,
          // Returned exactly once, never persisted in plaintext (same as
          // share tokens and MFA backup codes).
          inviteToken,
          inviteExpiresAt,
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          reply.code(409).send({ error: "That user already has this role at this organisation" });
          return;
        }
        throw err;
      }
    },
  );
}
