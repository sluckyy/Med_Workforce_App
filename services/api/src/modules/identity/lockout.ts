import type { PrismaClient, User } from "@prisma/client";

/**
 * Temporary account lockout after repeated authentication failures.
 *
 * Counts consecutive failed password and MFA-code attempts on User and,
 * at the threshold, sets lockedUntil for a short window. The lock clears
 * itself on expiry, so a stranger hammering a doctor's email address
 * can delay that doctor's login by minutes, never deny it outright — a
 * permanent lock would turn the brute-force defence into a denial-of-
 * service lever. (UserStatus.LOCKED remains the administrative,
 * human-cleared state and is untouched here.)
 *
 * Every response on the lockout path is the same generic 401 the caller
 * would get for a wrong password, so the lock is never an oracle for
 * "this account exists" or "the password was actually right".
 *
 * Complements, not replaces, the per-IP rate limits in app.ts: those
 * slow one source down; this bounds attempts against one account from
 * any number of sources.
 */
export const MAX_CONSECUTIVE_FAILURES = 5;
export const LOCKOUT_MS = 15 * 60 * 1000;

export function isTemporarilyLocked(user: Pick<User, "lockedUntil">, now = new Date()): boolean {
  return !!user.lockedUntil && user.lockedUntil > now;
}

// Returns true when this failure tipped the account into a lock.
export async function recordAuthFailure(prisma: PrismaClient, userId: string): Promise<boolean> {
  const user = await prisma.user.update({
    where: { id: userId },
    data: { failedLoginCount: { increment: 1 } },
  });
  if (user.failedLoginCount >= MAX_CONSECUTIVE_FAILURES) {
    await prisma.user.update({
      where: { id: userId },
      data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCKOUT_MS) },
    });
    return true;
  }
  return false;
}

export async function clearAuthFailures(prisma: PrismaClient, userId: string): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
  });
}
