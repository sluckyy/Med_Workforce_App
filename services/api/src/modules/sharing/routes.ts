import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma, ShareStatus, ShareAccessEventType } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { recordAuditEvent } from "../audit/index.js";
import { env } from "../../config/env.js";
import { notifyInBackground } from "../notifications/index.js";
import { hashPassword, verifyPassword } from "../identity/password.js";
import { generateShareToken, hashShareToken, generateOtpCode, signShareViewToken, verifyShareViewToken } from "./tokens.js";
import { buildBundle, type ShareBundle } from "./bundle.js";
import { renderCredentialPack } from "./pdf.js";

const MAX_EXPIRY_HOURS = 24 * 30; // 30 days — "mandatory, configurable short duration"
const MAX_OTP_FAILURES = 5;
// Per-IP limits on the accountless recipient endpoints; @fastify/rate-limit
// is registered with global: false in app.ts, so these opt in explicitly.
const RECIPIENT_RATE_LIMIT = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

const shareItemInput = z.object({
  itemType: z.enum(["CREDENTIAL", "PROCEDURAL_ENDORSEMENT"]),
  itemId: z.string().uuid(),
});

const createShareBody = z.object({
  recipientLabel: z.string().min(1).optional(),
  recipientContact: z.string().min(1).optional(),
  expiresInHours: z.number().int().min(1).max(MAX_EXPIRY_HOURS),
  otpRequired: z.boolean().default(false),
  items: z.array(shareItemInput).min(1),
});

function serializeShare(share: { id: string; recipientLabel: string | null; recipientContact: string | null; otpRequired: boolean; expiresAt: Date; status: ShareStatus; createdAt: Date; items: { itemType: string; itemId: string }[]; accessEvents: { event: ShareAccessEventType }[] }) {
  return {
    id: share.id,
    recipientLabel: share.recipientLabel,
    recipientContact: share.recipientContact,
    otpRequired: share.otpRequired,
    expiresAt: share.expiresAt,
    status: share.status,
    createdAt: share.createdAt,
    itemCount: share.items.length,
    accessEventCount: share.accessEvents.length,
  };
}

// Lazily flips ACTIVE -> EXPIRED on read rather than running a background
// job — the doctor's own list view and the recipient's link both go
// through this, so neither can see a stale ACTIVE status past expiresAt.
async function loadShareWithLazyExpiry(id: string) {
  const share = await prisma.credentialShare.findUnique({
    where: { id },
    include: { items: true, accessEvents: true },
  });
  if (!share) return null;
  if (share.status === ShareStatus.ACTIVE && share.expiresAt < new Date()) {
    const expired = await prisma.credentialShare.update({
      where: { id },
      data: { status: ShareStatus.EXPIRED },
      include: { items: true, accessEvents: true },
    });
    return expired;
  }
  return share;
}

// The recipient's view of a share: the snapshot taken at creation, or —
// for shares that predate snapshots — a live read, labelled as such by a
// null snapshotAt so neither the page nor the PDF can pass it off as frozen.
async function bundleFor(share: { practitionerId: string; snapshotJson: unknown; snapshotAt: Date | null; items: { itemType: string; itemId: string }[] }) {
  const bundle = (share.snapshotJson as ShareBundle | null) ?? (await buildBundle(prisma, share.practitionerId, share.items));
  return { bundle, snapshotAt: share.snapshotAt };
}

export function registerSharingRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------
  // Doctor-facing: build, list, revoke, audit trail
  // -------------------------------------------------------------------
  app.post("/v1/shares", { preHandler: app.authenticate }, async (request, reply) => {
    if (!request.authUser?.practitionerId) {
      reply.code(403).send({ error: "Forbidden" });
      return;
    }
    const parsed = createShareBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }
    const practitionerId = request.authUser.practitionerId;
    const { items, expiresInHours, otpRequired, ...rest } = parsed.data;

    const credentialIds = items.filter((i) => i.itemType === "CREDENTIAL").map((i) => i.itemId);
    const endorsementIds = items.filter((i) => i.itemType === "PROCEDURAL_ENDORSEMENT").map((i) => i.itemId);
    const [ownedCredentials, ownedEndorsements] = await Promise.all([
      credentialIds.length
        ? prisma.practitionerCredential.findMany({ where: { id: { in: credentialIds }, practitionerId } })
        : [],
      endorsementIds.length
        ? prisma.proceduralEndorsement.findMany({ where: { id: { in: endorsementIds }, practitionerId } })
        : [],
    ]);
    if (ownedCredentials.length !== credentialIds.length || ownedEndorsements.length !== endorsementIds.length) {
      reply.code(400).send({ error: "One or more items do not belong to this practitioner" });
      return;
    }

    const { token, tokenHash } = generateShareToken();
    const otpCode = otpRequired ? generateOtpCode() : null;
    const otpHash = otpCode ? await hashPassword(otpCode) : null;
    // Frozen here, once: see modules/sharing/bundle.ts.
    const snapshot = await buildBundle(prisma, practitionerId, items);
    const share = await prisma.credentialShare.create({
      data: {
        practitionerId,
        tokenHash,
        otpRequired,
        otpCodeHash: otpHash,
        expiresAt: new Date(Date.now() + expiresInHours * 60 * 60 * 1000),
        snapshotJson: snapshot as unknown as Prisma.InputJsonValue,
        snapshotAt: new Date(),
        ...rest,
        items: { create: items.map((i) => ({ itemType: i.itemType, itemId: i.itemId })) },
      },
      include: { items: true, accessEvents: true },
    });

    await recordAuditEvent(prisma, {
      eventType: "sharing.share.create",
      actorId: request.authUser.id,
      resourceType: "CredentialShare",
      resourceId: share.id,
      outcome: "success",
      metadata: { itemCount: items.length, otpRequired },
    });

    // The link goes to the recipient by email when they gave one; the OTP
    // deliberately does not — both factors in one channel would make the
    // OTP pointless, so the doctor relays the code separately, as before.
    if (env.doctorWebUrl) {
      notifyInBackground(prisma, {
        to: share.recipientContact,
        subject: "Credentials have been shared with you",
        body: `A practitioner has shared credentials with you via the Medical Workforce Passport.\n\nView them here (link expires ${share.expiresAt.toLocaleString("en-AU")}):\n${env.doctorWebUrl}/shares/${token}\n${otpRequired ? "\nYou will also need the access code the practitioner gives you directly." : ""}`,
        resourceType: "CredentialShare",
        resourceId: share.id,
        actorId: request.authUser.id,
      });
    }

    // The raw token (and OTP code, if any) are returned exactly once —
    // same one-time-reveal pattern as MFA backup codes and the timesheet
    // approval token — and never persisted in plaintext.
    reply.code(201).send({ ...serializeShare(share), shareToken: token, otpCode });
  });

  app.get("/v1/shares/me", { preHandler: app.authenticate }, async (request, reply) => {
    if (!request.authUser?.practitionerId) {
      reply.code(403).send({ error: "Forbidden" });
      return;
    }
    const shares = await prisma.credentialShare.findMany({
      where: { practitionerId: request.authUser.practitionerId },
      include: { items: true, accessEvents: true },
      orderBy: { createdAt: "desc" },
    });
    reply.send(shares.map(serializeShare));
  });

  app.post("/v1/shares/:id/revoke", { preHandler: app.authenticate }, async (request, reply) => {
    if (!request.authUser?.practitionerId) {
      reply.code(403).send({ error: "Forbidden" });
      return;
    }
    const { id } = request.params as { id: string };
    const share = await prisma.credentialShare.findUnique({ where: { id } });
    if (!share || share.practitionerId !== request.authUser.practitionerId) {
      reply.code(404).send({ error: "Not found" });
      return;
    }
    if (share.status !== ShareStatus.ACTIVE) {
      reply.code(409).send({ error: `Share is ${share.status}, not ACTIVE` });
      return;
    }

    await prisma.credentialShare.update({ where: { id }, data: { status: ShareStatus.REVOKED } });

    await recordAuditEvent(prisma, {
      eventType: "sharing.share.revoke",
      actorId: request.authUser.id,
      resourceType: "CredentialShare",
      resourceId: id,
      outcome: "success",
    });

    reply.code(204).send();
  });

  app.get("/v1/shares/:id/access-log", { preHandler: app.authenticate }, async (request, reply) => {
    if (!request.authUser?.practitionerId) {
      reply.code(403).send({ error: "Forbidden" });
      return;
    }
    const { id } = request.params as { id: string };
    const share = await prisma.credentialShare.findUnique({ where: { id } });
    if (!share || share.practitionerId !== request.authUser.practitionerId) {
      reply.code(404).send({ error: "Not found" });
      return;
    }
    const events = await prisma.shareAccessEvent.findMany({ where: { shareId: id }, orderBy: { occurredAt: "desc" } });
    reply.send(events.map((e) => ({ event: e.event, occurredAt: e.occurredAt })));
  });

  // -------------------------------------------------------------------
  // External recipient: no platform account, token-gated only — same
  // accountless pattern as modules/timesheet's approval link.
  // -------------------------------------------------------------------
  async function loadViewableShareOrNull(token: string) {
    const tokenHash = hashShareToken(token);
    const share = await prisma.credentialShare.findFirst({ where: { tokenHash } });
    if (!share) return { error: 404 as const };
    const fresh = await loadShareWithLazyExpiry(share.id);
    if (!fresh || fresh.status !== ShareStatus.ACTIVE) {
      return { error: 410 as const, shareId: share.id };
    }
    return { share: fresh };
  }

  app.get("/v1/shares/view/:token", RECIPIENT_RATE_LIMIT, async (request, reply) => {
    const { token } = request.params as { token: string };
    const result = await loadViewableShareOrNull(token);
    if (result.error === 404) {
      reply.code(404).send({ error: "Not found" });
      return;
    }
    if (result.error === 410) {
      await recordAuditEvent(prisma, {
        eventType: "sharing.access.failed",
        resourceType: "CredentialShare",
        resourceId: result.shareId,
        outcome: "failure",
        metadata: { reason: "expired_or_revoked" },
      });
      reply.code(410).send({ error: "This share link has expired or been revoked" });
      return;
    }
    const { share } = result;

    await prisma.shareAccessEvent.create({ data: { shareId: share.id, event: ShareAccessEventType.OPEN } });

    if (share.otpRequired) {
      reply.send({ recipientLabel: share.recipientLabel, otpRequired: true });
      return;
    }

    await prisma.shareAccessEvent.create({ data: { shareId: share.id, event: ShareAccessEventType.VIEW } });
    const { bundle, snapshotAt } = await bundleFor(share);
    reply.send({ recipientLabel: share.recipientLabel, otpRequired: false, snapshotAt, expiresAt: share.expiresAt, ...bundle });
  });

  // The PDF pack: the same snapshot, watermarked for the recipient. For an
  // OTP share the caller proves they cleared the code with the viewToken
  // the unlock response gave them (query string, because this is a plain
  // download link); for a plain share the link token is the credential,
  // exactly as for the page.
  app.get("/v1/shares/view/:token/pdf", RECIPIENT_RATE_LIMIT, async (request, reply) => {
    const { token } = request.params as { token: string };
    const result = await loadViewableShareOrNull(token);
    if (result.error === 404) {
      reply.code(404).send({ error: "Not found" });
      return;
    }
    if (result.error === 410) {
      reply.code(410).send({ error: "This share link has expired or been revoked" });
      return;
    }
    const { share } = result;
    if (share.otpRequired) {
      const access = (request.query as { access?: string }).access;
      if (!access || !verifyShareViewToken(access, share.id)) {
        reply.code(401).send({ error: "Enter the one-time code first" });
        return;
      }
    }
    const { bundle, snapshotAt } = await bundleFor(share);
    const pdf = await renderCredentialPack(bundle, {
      shareId: share.id,
      recipientLabel: share.recipientLabel,
      snapshotAt,
      expiresAt: share.expiresAt,
      generatedAt: new Date(),
    });
    await prisma.shareAccessEvent.create({ data: { shareId: share.id, event: ShareAccessEventType.DOWNLOAD } });
    reply
      .header("Content-Type", "application/pdf")
      .header("Content-Disposition", `attachment; filename="credential-pack-${share.id.slice(0, 8)}.pdf"`)
      .send(pdf);
  });

  app.post("/v1/shares/view/:token/unlock", RECIPIENT_RATE_LIMIT, async (request, reply) => {
    const { token } = request.params as { token: string };
    const result = await loadViewableShareOrNull(token);
    if (result.error === 404) {
      reply.code(404).send({ error: "Not found" });
      return;
    }
    if (result.error === 410) {
      reply.code(410).send({ error: "This share link has expired or been revoked" });
      return;
    }
    const { share } = result;
    const parsed = z.object({ code: z.string().min(1) }).safeParse(request.body);
    if (!parsed.success || !share.otpCodeHash) {
      reply.code(400).send({ error: "Invalid request" });
      return;
    }

    const valid = await verifyPassword(parsed.data.code, share.otpCodeHash);
    if (!valid) {
      await prisma.shareAccessEvent.create({ data: { shareId: share.id, event: ShareAccessEventType.FAILED } });
      // A 6-digit code survives only a bounded number of guesses. Past the
      // limit the share is revoked outright (visible to the doctor as
      // REVOKED in their list, with the reason in the audit trail) and
      // they issue a fresh one — safer than a lock that silently lifts.
      const failures = await prisma.shareAccessEvent.count({ where: { shareId: share.id, event: ShareAccessEventType.FAILED } });
      if (failures >= MAX_OTP_FAILURES) {
        await prisma.credentialShare.update({ where: { id: share.id }, data: { status: ShareStatus.REVOKED } });
        await recordAuditEvent(prisma, {
          eventType: "sharing.share.revoke",
          resourceType: "CredentialShare",
          resourceId: share.id,
          outcome: "success",
          metadata: { reason: "otp_lockout", failures },
        });
        reply.code(410).send({ error: "Too many incorrect codes — this share link has been revoked. Ask the sender for a new one." });
        return;
      }
      reply.code(401).send({ error: "Invalid code" });
      return;
    }

    await prisma.shareAccessEvent.create({ data: { shareId: share.id, event: ShareAccessEventType.VIEW } });
    const { bundle, snapshotAt } = await bundleFor(share);
    reply.send({
      recipientLabel: share.recipientLabel,
      otpRequired: false,
      snapshotAt,
      expiresAt: share.expiresAt,
      // Lets the PDF download prove the OTP was cleared without a second
      // prompt — short-lived, this share only (tokens.ts).
      viewToken: signShareViewToken(share.id),
      ...bundle,
    });
  });
}
