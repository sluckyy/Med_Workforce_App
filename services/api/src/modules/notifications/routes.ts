import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../../prisma.js";
import { recordAuditEvent } from "../audit/index.js";
import { processDue, requeue } from "./queue.js";

// The dead-letter view and its two actions, for a PLATFORM_SECURITY_ADMIN.
// Bodies are never returned here: the subject, recipient, attempts and
// last error are what an operator needs, and share and approval links
// have no business in an admin list.
const listQuery = z.object({
  status: z.enum(["PENDING", "SENT", "RETRYING", "DEAD", "SKIPPED"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export function registerNotificationAdminRoutes(app: FastifyInstance) {
  const guard = { preHandler: [app.authenticate, app.requireOrgRole("PLATFORM_SECURITY_ADMIN")] };

  app.get("/v1/admin/outbound-email", guard, async (request, reply) => {
    const parsed = listQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
    const rows = await prisma.outboundEmail.findMany({
      where: parsed.data.status ? { status: parsed.data.status } : { status: { in: ["DEAD", "RETRYING"] } },
      orderBy: { updatedAt: "desc" },
      take: parsed.data.limit,
    });
    reply.send(
      rows.map((r) => ({
        id: r.id,
        to: r.to,
        subject: r.subject,
        status: r.status,
        attempts: r.attempts,
        nextAttemptAt: r.nextAttemptAt,
        lastError: r.lastError,
        resourceType: r.resourceType,
        resourceId: r.resourceId,
        createdAt: r.createdAt,
        sentAt: r.sentAt,
      })),
    );
  });

  app.post("/v1/admin/outbound-email/:id/retry", guard, async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = await requeue(prisma, id);
    if (!row) return reply.code(404).send({ error: "Not found, or already sent" });
    await recordAuditEvent(prisma, {
      eventType: "notification.email.requeue",
      actorId: request.authUser!.id,
      resourceType: "OutboundEmail",
      resourceId: id,
      outcome: "success",
    });
    reply.send({ id: row.id, status: row.status, attempts: row.attempts, nextAttemptAt: row.nextAttemptAt });
  });

  // Runs one worker tick now (the worker also runs every minute on its own).
  app.post("/v1/admin/outbound-email/process-due", guard, async (_request, reply) => {
    const processed = await processDue(prisma);
    reply.send({ processed });
  });
}
