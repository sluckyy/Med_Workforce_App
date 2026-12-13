import type { OutboundEmail, PrismaClient } from "@prisma/client";
import { recordAuditEvent } from "../audit/index.js";
import { emailConfigured, sendEmail } from "./email.js";

/**
 * The outbound email queue. Every send goes through a row in OutboundEmail:
 * attempted immediately on enqueue, and on failure retried by the worker on
 * a widening schedule until the last attempt leaves it DEAD — still there,
 * with its last error, for an administrator to inspect and re-queue.
 *
 * Multiple API replicas may run the worker at once; the claim uses
 * FOR UPDATE SKIP LOCKED so a row is only ever processed by one of them.
 *
 * What is NOT retried: a decision not to send (no recipient, practitioner
 * opted out, no provider configured). Those are SKIPPED at once — retrying
 * would not change the answer, and an unconfigured provider is a
 * deployment fact to surface, not a transient to wait out.
 */
export const RETRY_SCHEDULE_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 12 * 3_600_000];
export const MAX_ATTEMPTS = RETRY_SCHEDULE_MS.length + 1;

export function nextAttemptAfter(attempts: number, now = new Date()): Date | null {
  const delay = RETRY_SCHEDULE_MS[attempts - 1];
  return delay === undefined ? null : new Date(now.getTime() + delay);
}

async function audit(prisma: PrismaClient, row: OutboundEmail, status: string, detail: Record<string, unknown>) {
  try {
    await recordAuditEvent(prisma, {
      eventType: `notification.email.${status}`,
      actorId: row.actorId ?? undefined,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      outcome: status === "failed" || status === "dead" ? "failure" : "success",
      metadata: { subject: row.subject, outboundEmailId: row.id, attempt: row.attempts, ...detail },
    });
  } catch (err) {
    console.error("notification audit failed", err);
  }
}

// One delivery attempt for a row, recording the outcome on it.
export async function attemptSend(prisma: PrismaClient, row: OutboundEmail): Promise<OutboundEmail> {
  const attempts = row.attempts + 1;
  const result = emailConfigured()
    ? await sendEmail(row.to, row.subject, row.body)
    : ({ outcome: "failed", reason: "email provider not configured" } as const);
  if (result.outcome === "sent") {
    const updated = await prisma.outboundEmail.update({
      where: { id: row.id },
      data: { status: "SENT", attempts, sentAt: new Date(), messageId: result.messageId, lastError: null, nextAttemptAt: null },
    });
    await audit(prisma, updated, "sent", { messageId: result.messageId, to: row.to });
    return updated;
  }
  const next = nextAttemptAfter(attempts);
  const updated = await prisma.outboundEmail.update({
    where: { id: row.id },
    data: { status: next ? "RETRYING" : "DEAD", attempts, lastError: result.reason, nextAttemptAt: next },
  });
  await audit(prisma, updated, next ? "failed" : "dead", {
    reason: result.reason,
    to: row.to,
    ...(next ? { nextAttemptAt: next.toISOString() } : { attempts }),
  });
  return updated;
}

// Claims due rows (at most `limit`), one worker at a time per row, and
// attempts each. Returns how many were processed.
export async function processDue(prisma: PrismaClient, limit = 20, now = new Date()): Promise<number> {
  const claimed = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<OutboundEmail[]>`
      SELECT * FROM "OutboundEmail"
      WHERE status = 'RETRYING' AND "nextAttemptAt" <= ${now}
      ORDER BY "nextAttemptAt" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED`;
    if (rows.length === 0) return rows;
    // Mark PENDING while in flight so a concurrent worker's claim skips them
    // even after this transaction commits.
    await tx.outboundEmail.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { status: "PENDING" } });
    return rows;
  });
  for (const row of claimed) {
    try {
      await attemptSend(prisma, { ...row, status: "PENDING" });
    } catch (err) {
      // Never let one row's unexpected throw strand the others: put it back
      // on the schedule as a failed attempt.
      const attempts = row.attempts + 1;
      const next = nextAttemptAfter(attempts);
      await prisma.outboundEmail.update({
        where: { id: row.id },
        data: { status: next ? "RETRYING" : "DEAD", attempts, lastError: err instanceof Error ? err.message : String(err), nextAttemptAt: next },
      });
    }
  }
  // Housekeeping that rides on the same tick: expired rate-limit buckets.
  await prisma.rateLimitBucket.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 60_000) } } });
  return claimed.length;
}

// Re-queues a DEAD (or stuck) row for an immediate attempt; attempts keep
// counting, so a row that dies again is visible as such.
export async function requeue(prisma: PrismaClient, id: string): Promise<OutboundEmail | null> {
  const row = await prisma.outboundEmail.findUnique({ where: { id } });
  if (!row || row.status === "SENT") return null;
  return prisma.outboundEmail.update({ where: { id }, data: { status: "RETRYING", nextAttemptAt: new Date() } });
}

export interface WorkerHandle {
  stop: () => void;
}

// The in-process worker: one tick a minute, overlapping ticks prevented.
export function startOutboundEmailWorker(
  prisma: PrismaClient,
  log: { info: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void },
  intervalMs = 60_000,
): WorkerHandle {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const n = await processDue(prisma);
      if (n > 0) log.info({ processed: n }, "outbound email worker tick");
    } catch (err) {
      log.error(err, "outbound email worker tick failed");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
