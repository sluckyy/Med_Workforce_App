import type { PrismaClient } from "@prisma/client";
import { recordAuditEvent } from "../audit/index.js";
import { emailConfigured } from "./email.js";
import { attemptSend } from "./queue.js";

/**
 * Notifications.
 *
 * Owns: getting a link or a heads-up to the person who needs it — a share
 * recipient, a timesheet approver, a doctor with a booking to confirm.
 * Does not own: the thing being notified about; callers pass a finished
 * message and a recipient, and this module reports what happened.
 *
 * Email only, via Azure Communication Services. Every attempt is audited
 * as sent / skipped / failed with the reason — including an unexpected
 * throw anywhere in the pipeline — so "did the approver ever get the link"
 * is answerable from the audit trail and a failure is never silent. A
 * notification is never load-bearing: callers still return the raw token
 * once, exactly as before, so a send failure degrades to "staff copy the
 * link" rather than a stuck workflow — and no caller awaits delivery on
 * its own response path.
 *
 * A doctor's NOTIFICATION preference (modules/preferences) with
 * channel "none" opts them out of doctor-targeted mail; external
 * recipients (approvers, share recipients) have no preferences to consult.
 *
 * Every send is a row in OutboundEmail (queue.ts): attempted at once, and
 * on failure retried by the in-process worker on a widening schedule until
 * it is DEAD — still there, with its last error, for an administrator to
 * inspect and re-queue (GET/POST /v1/admin/outbound-email). A decision not
 * to send (no recipient, opted out, no provider) is recorded as SKIPPED,
 * not retried. Each attempt is still audited, so the audit trail remains
 * a complete record and the queue is the operational view.
 *
 * Documented gaps: email only (no SMS, so quiet hours have nothing to
 * apply to); delivery after ACS acceptance is not observed.
 */
export interface Notification {
  to: string | null | undefined;
  subject: string;
  body: string;
  resourceType: string;
  resourceId: string;
  actorId: string;
  // When set, the recipient is a practitioner whose NOTIFICATION preference
  // is honoured; external recipients leave this unset.
  practitionerId?: string;
}

export type NotifyStatus = "sent" | "skipped" | "failed";

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function notify(prisma: PrismaClient, n: Notification): Promise<NotifyStatus> {
  const skip = async (reason: string): Promise<NotifyStatus> => {
    try {
      await prisma.outboundEmail.create({
        data: {
          to: n.to ?? "",
          subject: n.subject,
          body: n.body,
          status: "SKIPPED",
          lastError: reason,
          resourceType: n.resourceType,
          resourceId: n.resourceId,
          actorId: n.actorId,
          practitionerId: n.practitionerId,
        },
      });
      await recordAuditEvent(prisma, {
        eventType: "notification.email.skipped",
        actorId: n.actorId,
        resourceType: n.resourceType,
        resourceId: n.resourceId,
        outcome: "success",
        metadata: { subject: n.subject, reason },
      });
    } catch (err) {
      console.error("notification skip record failed", err);
    }
    return "skipped";
  };

  try {
    if (!n.to || !EMAIL_SHAPE.test(n.to)) {
      return skip(n.to ? "recipient is not an email address" : "no recipient given");
    }
    if (n.practitionerId) {
      const pref = await prisma.practitionerPreference.findFirst({
        where: { practitionerId: n.practitionerId, dimension: "NOTIFICATION", OR: [{ effectiveTo: null }, { effectiveTo: { gt: new Date() } }] },
      });
      const channel = ((pref?.valueJson ?? {}) as Record<string, unknown>).channel;
      if (typeof channel === "string" && channel.toLowerCase() === "none") {
        return skip("practitioner opted out of notifications");
      }
    }
    if (!emailConfigured()) {
      return skip("email provider not configured");
    }
    const row = await prisma.outboundEmail.create({
      data: {
        to: n.to,
        subject: n.subject,
        body: n.body,
        status: "PENDING",
        resourceType: n.resourceType,
        resourceId: n.resourceId,
        actorId: n.actorId,
        practitionerId: n.practitionerId,
      },
    });
    const after = await attemptSend(prisma, row);
    return after.status === "SENT" ? "sent" : "failed";
  } catch (err) {
    // The queue row itself could not be written or attempted: audited, so
    // the failure is never silent, and the caller's own response path is
    // unaffected as always.
    try {
      await recordAuditEvent(prisma, {
        eventType: "notification.email.failed",
        actorId: n.actorId,
        resourceType: n.resourceType,
        resourceId: n.resourceId,
        outcome: "failure",
        metadata: { subject: n.subject, reason: err instanceof Error ? err.message : String(err), to: n.to },
      });
    } catch (auditErr) {
      console.error("notification audit failed", auditErr);
    }
    return "failed";
  }
}

export function notifyInBackground(prisma: PrismaClient, n: Notification): void {
  void notify(prisma, n);
}

export { startOutboundEmailWorker, processDue, requeue } from "./queue.js";
export { registerNotificationAdminRoutes } from "./routes.js";
