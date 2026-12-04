import type { PrismaClient } from "@prisma/client";

/**
 * What a share actually contains. Built once, at share creation, and
 * stored on CredentialShare.snapshotJson: from then on the recipient
 * sees this frozen copy, not the live record, so a later edit (or
 * expiry, or revocation of a verification) cannot change what an
 * already-issued share shows — and the doctor's "what did I share with
 * them" and the recipient's "what did they show me" agree forever.
 *
 * Deliberately a plain-JSON shape with no ids: nothing in it lets the
 * recipient reach back into the platform.
 */
export interface ShareBundle {
  practitioner: { displayName: string } | null;
  credentials: Array<{
    code: string;
    name: string;
    category: string;
    issuer: string | null;
    referenceNumber: string | null;
    issueDate: Date | string | null;
    expiryDate: Date | string | null;
    status: string;
  }>;
  proceduralEndorsements: Array<{
    endorsementType: string;
    awardingBody: string | null;
    awardedAt: Date | string | null;
    currencyStatus: string;
  }>;
}

export async function buildBundle(
  prisma: PrismaClient,
  practitionerId: string,
  items: { itemType: string; itemId: string }[],
): Promise<ShareBundle> {
  const credentialIds = items.filter((i) => i.itemType === "CREDENTIAL").map((i) => i.itemId);
  const endorsementIds = items.filter((i) => i.itemType === "PROCEDURAL_ENDORSEMENT").map((i) => i.itemId);
  const [practitioner, credentials, endorsements] = await Promise.all([
    prisma.practitioner.findUnique({ where: { id: practitionerId }, select: { displayName: true } }),
    credentialIds.length
      ? prisma.practitionerCredential.findMany({ where: { id: { in: credentialIds } }, include: { definition: true } })
      : [],
    endorsementIds.length ? prisma.proceduralEndorsement.findMany({ where: { id: { in: endorsementIds } } }) : [],
  ]);
  return {
    practitioner: practitioner ? { displayName: practitioner.displayName } : null,
    credentials: credentials.map((c) => ({
      code: c.definition.code,
      name: c.definition.name,
      category: c.definition.category,
      issuer: c.issuer,
      referenceNumber: c.referenceNumber,
      issueDate: c.issueDate,
      expiryDate: c.expiryDate,
      status: c.status,
    })),
    proceduralEndorsements: endorsements.map((e) => ({
      endorsementType: e.endorsementType,
      awardingBody: e.awardingBody,
      awardedAt: e.awardedAt,
      currencyStatus: e.currencyStatus,
    })),
  };
}
