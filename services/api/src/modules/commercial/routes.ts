import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Prisma, CandidateStatus, AgencyProposalStatus, VacancyStatus, type PrismaClient } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { recordAuditEvent } from "../audit/index.js";
import { agencyCoversCategory, engagementCategory, findActiveAgreement } from "./agreements.js";
import { advanceSourcingStage, audienceAdmits, resolveSourcingState, serializeSourcingState, sourcingStagesSchema } from "./sourcing.js";
import { createHash, randomBytes } from "node:crypto";
import { env } from "../../config/env.js";
import { notifyInBackground } from "../notifications/index.js";

// Consent links: opaque, hashed at rest (the share-token pattern).
function newConsentToken() {
  const token = randomBytes(32).toString("hex");
  return { token, hash: createHash("sha256").update(token).digest("hex") };
}
const hashConsentToken = (t: string) => createHash("sha256").update(t).digest("hex");
const CONSENT_RATE_LIMIT = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

// Agency panel administration (register/suspend an agency, author its fee
// agreements) is a state-level procurement authority, not tied to any one
// hospital's organisation — same not-org-scoped shape as
// modules/assurance's CREDENTIAL_OFFICER routes.
const PANEL_ADMIN_ROLE = "PROCUREMENT" as const;
// Who, on the hospital/LHN side, can read agency proposals and their
// commercial terms for a vacancy. Matches §25's "Procurement/workforce
// delegated" access note for the Commercial compartment.
const STAFF_COMMERCIAL_READ_ROLES = ["MEDICAL_WORKFORCE", "PROCUREMENT", "FINANCE"] as const;
const WORKFORCE_ROLE = "MEDICAL_WORKFORCE" as const;

const registerAgencyBody = z.object({
  organisationId: z.string().uuid(),
  categories: z.array(z.string().min(1)).optional(),
  effectiveFrom: z.coerce.date().optional(),
  effectiveTo: z.coerce.date().optional(),
});

const updateAgencyBody = z
  .object({
    panelStatus: z.enum(["ELIGIBLE", "SUSPENDED", "EXPIRED", "INELIGIBLE"]).optional(),
    categories: z.array(z.string().min(1)).optional(),
    effectiveFrom: z.coerce.date().optional(),
    effectiveTo: z.coerce.date().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: "No fields to update" });

const createAgreementBody = z.object({
  category: z.string().min(1).optional(),
  feeModel: z.enum(["PERCENT", "FIXED", "MARKUP", "OTHER"]),
  terms: z.record(z.string(), z.unknown()),
  effectiveFrom: z.coerce.date().optional(),
  effectiveTo: z.coerce.date().optional(),
});

const submitProposalBody = z.object({
  vacancyId: z.string().uuid(),
  email: z.string().email(),
  // Required when no registered practitioner has that email: the spec's
  // "represented identity" for a candidate the agency vouches for before
  // they have an account. Resolved to a Candidate the moment they register
  // with that email (resolveRepresentedProposals).
  representedCandidate: z
    .object({
      displayName: z.string().min(1),
      ahpraNumber: z.string().min(1).optional(),
      phone: z.string().min(1).optional(),
      note: z.string().max(500).optional(),
    })
    .strict()
    .optional(),
});

const createPolicyBody = z.object({
  name: z.string().min(1),
  stages: sourcingStagesSchema,
  effectiveFrom: z.coerce.date().optional(),
});

// Who may author and publish an organisation's sourcing policies and move
// a cascade on early: the workforce team that runs sourcing, or
// procurement, which owns the panel the cascade opens to.
const SOURCING_ROLES = ["MEDICAL_WORKFORCE", "PROCUREMENT"] as const;

const sourcingExceptionBody = z.object({
  reason: z.string().min(1),
  authority: z.string().min(1).optional(),
  evidence: z.string().min(1).optional(),
});

const createPlacementBody = z.object({
  practitionerId: z.string().uuid(),
  roleTemplateId: z.string().uuid(),
  startDate: z.coerce.date(),
  endDate: z.coerce.date().optional(),
});

function serializeAgency(agency: {
  id: string;
  organisationId: string;
  panelStatus: string;
  categoriesJson: unknown;
  effectiveFrom: Date | null;
  effectiveTo: Date | null;
  organisation: { name: string };
}) {
  return {
    id: agency.id,
    organisationId: agency.organisationId,
    organisationName: agency.organisation.name,
    panelStatus: agency.panelStatus,
    categories: agency.categoriesJson,
    effectiveFrom: agency.effectiveFrom,
    effectiveTo: agency.effectiveTo,
  };
}

// An agency's own AGENCY_USER account is never looked up by an org-id URL
// param (unlike every other staff role in this app) — the agency's panel
// membership, not an arbitrary org id the caller could type into the URL,
// is what decides which Agency row they act as.
async function resolveCallerAgency(request: FastifyRequest) {
  const membership = request.authUser?.memberships.find((m) => m.role === "AGENCY_USER");
  if (!membership) return null;
  const agency = await prisma.agency.findUnique({ where: { organisationId: membership.organisationId } });
  return agency;
}

/**
 * A represented candidate has registered: every proposal waiting on that
 * email becomes a real Candidate (AGENCY_PROPOSED, sourced from the
 * agency) on its vacancy and is linked to it. Called from the
 * registration route; idempotent. Nothing is ever resolved against a
 * different email than the agency named.
 */
export async function resolveRepresentedProposals(
  db: PrismaClient,
  practitioner: { id: string; email: string },
): Promise<number> {
  const pending = await db.agencyProposal.findMany({
    where: { representedEmail: practitioner.email.trim().toLowerCase(), candidateId: null, vacancyId: { not: null } },
  });
  let resolved = 0;
  for (const proposal of pending) {
    try {
      await db.$transaction(async (tx) => {
        const candidate = await tx.candidate.upsert({
          where: { vacancyId_practitionerId: { vacancyId: proposal.vacancyId!, practitionerId: practitioner.id } },
          create: {
            vacancyId: proposal.vacancyId!,
            practitionerId: practitioner.id,
            sourceType: "AGENCY",
            sourceId: proposal.agencyId,
            status: CandidateStatus.AGENCY_PROPOSED,
          },
          update: {},
        });
        await tx.agencyProposal.update({
          where: { id: proposal.id },
          data: {
            candidateId: candidate.id,
            practitionerId: practitioner.id,
            representedIdentityJson: {
              ...((proposal.representedIdentityJson as Record<string, unknown> | null) ?? {}),
              registered: true,
              registeredAt: new Date().toISOString(),
            } as Prisma.InputJsonValue,
          },
        });
      });
      await recordAuditEvent(db, {
        eventType: "commercial.proposal.resolve",
        actorId: practitioner.id,
        resourceType: "AgencyProposal",
        resourceId: proposal.id,
        outcome: "success",
        metadata: { vacancyId: proposal.vacancyId, agencyId: proposal.agencyId },
      });
      resolved++;
    } catch (err) {
      // Another proposal already holds this candidate (one agency per
      // candidate per vacancy): leave this one unresolved and say so.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        await recordAuditEvent(db, {
          eventType: "commercial.proposal.resolve",
          actorId: practitioner.id,
          resourceType: "AgencyProposal",
          resourceId: proposal.id,
          outcome: "failure",
          metadata: { reason: "candidate already represented on this vacancy" },
        });
        continue;
      }
      throw err;
    }
  }
  return resolved;
}

export function registerCommercialRoutes(app: FastifyInstance) {
  // -------------------------------------------------------------------
  // Candidate consent (accountless: the emailed link is the credential)
  // -------------------------------------------------------------------
  async function loadConsentProposal(token: string) {
    return prisma.agencyProposal.findUnique({
      where: { consentTokenHash: hashConsentToken(token) },
      include: { agency: { include: { organisation: true } }, vacancy: { include: { roleTemplate: true, facility: true, organisation: true } } },
    });
  }

  app.get("/v1/commercial/consent/:token", CONSENT_RATE_LIMIT, async (request, reply) => {
    const { token } = request.params as { token: string };
    const p = await loadConsentProposal(token);
    if (!p) return reply.code(404).send({ error: "Not found" });
    reply.send({
      agency: p.agency.organisation.name,
      candidateName: (p.representedIdentityJson as { displayName?: string } | null)?.displayName ?? null,
      vacancy: p.vacancy
        ? { roleTemplate: p.vacancy.roleTemplate.name, facility: p.vacancy.facility.name, organisation: p.vacancy.organisation.name, startAt: p.vacancy.startAt, endAt: p.vacancy.endAt }
        : null,
      proposalStatus: p.status,
      consent: { status: p.consentStatus, respondedAt: p.consentRespondedAt },
    });
  });

  app.post("/v1/commercial/consent/:token", CONSENT_RATE_LIMIT, async (request, reply) => {
    const { token } = request.params as { token: string };
    const parsed = z.object({ decision: z.enum(["CONFIRM", "DECLINE"]) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
    const p = await loadConsentProposal(token);
    if (!p) return reply.code(404).send({ error: "Not found" });
    if (p.consentStatus !== "PENDING") return reply.code(409).send({ error: `Already ${p.consentStatus.toLowerCase()}` });
    const confirm = parsed.data.decision === "CONFIRM";
    await prisma.$transaction([
      prisma.agencyProposal.update({
        where: { id: p.id },
        data: {
          consentStatus: confirm ? "CONFIRMED" : "DECLINED",
          consentRespondedAt: new Date(),
          // A decline withdraws the proposal outright (if still open).
          ...(!confirm && p.status === AgencyProposalStatus.SUBMITTED ? { status: AgencyProposalStatus.WITHDRAWN } : {}),
        },
      }),
      ...(!confirm && p.candidateId && p.status === AgencyProposalStatus.SUBMITTED
        ? [prisma.candidate.update({ where: { id: p.candidateId }, data: { status: CandidateStatus.WITHDRAWN } })]
        : []),
    ]);
    await recordAuditEvent(prisma, {
      eventType: confirm ? "commercial.proposal.consent.confirm" : "commercial.proposal.consent.decline",
      resourceType: "AgencyProposal",
      resourceId: p.id,
      outcome: "success",
      metadata: { agencyId: p.agencyId, vacancyId: p.vacancyId, withdrawn: !confirm && p.status === AgencyProposalStatus.SUBMITTED },
    });
    reply.send({ consent: confirm ? "CONFIRMED" : "DECLINED", proposalStatus: !confirm && p.status === AgencyProposalStatus.SUBMITTED ? "WITHDRAWN" : p.status });
  });

  // -------------------------------------------------------------------
  // Agency performance (AN-003): per agency, over a window
  // -------------------------------------------------------------------
  app.get(
    "/v1/commercial/agencies/performance",
    { preHandler: [app.authenticate, app.requireOrgRole(PANEL_ADMIN_ROLE, "FINANCE", WORKFORCE_ROLE)] },
    async (request, reply) => {
      const q = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).safeParse(request.query);
      if (!q.success) return reply.code(400).send({ error: "Invalid request", details: q.error.flatten() });
      const to = q.data.to ?? new Date();
      const from = q.data.from ?? new Date(to.getTime() - 90 * 24 * 3_600_000);
      const [agencies, proposals, bookings] = await Promise.all([
        prisma.agency.findMany({ include: { organisation: true }, orderBy: { organisation: { name: "asc" } } }),
        prisma.agencyProposal.findMany({
          where: { submittedAt: { gte: from, lte: to } },
          include: { vacancy: { include: { sourcingRuns: true } } },
        }),
        // Bookings carry no timestamp of their own; the window is the shift's.
        prisma.booking.findMany({ where: { vacancy: { startAt: { gte: from, lte: to } }, sourceType: "AGENCY", commercialSnapshotJson: { not: Prisma.JsonNull } } }),
      ]);
      const median = (xs: number[]) => {
        if (xs.length === 0) return null;
        const s = [...xs].sort((a, b) => a - b);
        const mid = Math.floor(s.length / 2);
        return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
      };
      // Response time: from when the vacancy was open to agencies (the first
      // history entry of a stage admitting them, else the vacancy's own open
      // time as recorded by its first run, else creation) to the proposal.
      const openedToAgencies = (v: NonNullable<(typeof proposals)[number]["vacancy"]>): Date => {
        const run = v.sourcingRuns[0];
        const history = (run?.stageHistoryJson as Array<{ stage: string; enteredAt: string }> | null) ?? [];
        const entry = history.find((h) => h.stage === "PANEL_AGENCY_OPEN" || h.stage === "ALL_OPEN");
        return entry ? new Date(entry.enteredAt) : run?.openedAt ?? v.createdAt;
      };
      const rows = agencies.map((a) => {
        const mine = proposals.filter((p) => p.agencyId === a.id);
        const accepted = mine.filter((p) => p.status === AgencyProposalStatus.ACCEPTED).length;
        const responseHours = mine.filter((p) => p.vacancy).map((p) => (p.submittedAt.getTime() - openedToAgencies(p.vacancy!).getTime()) / 3_600_000).filter((h) => h >= 0);
        const myBookings = bookings.filter((b) => (b.commercialSnapshotJson as { agencyId?: string } | null)?.agencyId === a.id);
        const percents = myBookings
          .map((b) => (b.commercialSnapshotJson as { feeModel?: string; terms?: { percent?: number } } | null))
          .filter((s) => s?.feeModel === "PERCENT" && typeof s.terms?.percent === "number")
          .map((s) => s!.terms!.percent as number);
        return {
          agencyId: a.id,
          agencyName: a.organisation.name,
          panelStatus: a.panelStatus,
          categories: a.categoriesJson,
          proposals: {
            submitted: mine.length,
            accepted,
            declined: mine.filter((p) => p.status === AgencyProposalStatus.DECLINED).length,
            withdrawn: mine.filter((p) => p.status === AgencyProposalStatus.WITHDRAWN).length,
            // Proposals made before the candidate had an account (whether or
            // not they have registered since).
            represented: mine.filter((p) => {
              const idj = p.representedIdentityJson as { registered?: boolean; registeredAt?: string } | null;
              return idj?.registered === false || !!idj?.registeredAt;
            }).length,
            consentConfirmed: mine.filter((p) => p.consentStatus === "CONFIRMED").length,
            consentDeclined: mine.filter((p) => p.consentStatus === "DECLINED").length,
          },
          fillRate: mine.length ? Math.round((accepted / mine.length) * 1000) / 10 : null,
          medianResponseHours: median(responseHours) === null ? null : Math.round(median(responseHours)! * 10) / 10,
          bookings: myBookings.length,
          averageFeePercent: percents.length ? Math.round((percents.reduce((x, y) => x + y, 0) / percents.length) * 10) / 10 : null,
        };
      });
      reply.send({ from, to, agencies: rows });
    },
  );

  // -------------------------------------------------------------------
  // Sourcing policies (org-scoped) and the cascade on a vacancy
  // -------------------------------------------------------------------
  app.post(
    "/v1/organisations/:organisationId/sourcing-policies",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", ...SOURCING_ROLES)] },
    async (request, reply) => {
      const parsed = createPolicyBody.safeParse(request.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
        return;
      }
      const { organisationId } = request.params as { organisationId: string };
      const policy = await prisma.sourcingPolicy.create({
        data: {
          orgId: organisationId,
          name: parsed.data.name,
          stagesJson: parsed.data.stages as unknown as Prisma.InputJsonValue,
          effectiveFrom: parsed.data.effectiveFrom,
        },
      });
      await recordAuditEvent(prisma, {
        eventType: "commercial.sourcing-policy.create",
        actorId: request.authUser!.id,
        actingOrgId: organisationId,
        resourceType: "SourcingPolicy",
        resourceId: policy.id,
        outcome: "success",
        metadata: { stages: parsed.data.stages.map((st) => st.audience) },
      });
      reply.code(201).send(policy);
    },
  );

  app.get(
    "/v1/organisations/:organisationId/sourcing-policies",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", ...SOURCING_ROLES, "FINANCE", "CREDENTIAL_OFFICER", "SCOPE_APPROVER")] },
    async (request, reply) => {
      const { organisationId } = request.params as { organisationId: string };
      const policies = await prisma.sourcingPolicy.findMany({ where: { orgId: organisationId }, orderBy: { name: "asc" } });
      reply.send(policies.map((p) => ({ id: p.id, name: p.name, version: p.version, status: p.status, stages: p.stagesJson, effectiveFrom: p.effectiveFrom })));
    },
  );

  app.post(
    "/v1/organisations/:organisationId/sourcing-policies/:id/publish",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", ...SOURCING_ROLES)] },
    async (request, reply) => {
      const { organisationId, id } = request.params as { organisationId: string; id: string };
      const policy = await prisma.sourcingPolicy.findUnique({ where: { id } });
      if (!policy || policy.orgId !== organisationId) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      if (policy.status === "PUBLISHED") {
        reply.code(409).send({ error: "Policy is already PUBLISHED" });
        return;
      }
      const updated = await prisma.sourcingPolicy.update({
        where: { id },
        data: { status: "PUBLISHED", approvedBy: request.authUser!.id, effectiveFrom: policy.effectiveFrom ?? new Date() },
      });
      await recordAuditEvent(prisma, {
        eventType: "commercial.sourcing-policy.publish",
        actorId: request.authUser!.id,
        actingOrgId: organisationId,
        resourceType: "SourcingPolicy",
        resourceId: id,
        outcome: "success",
      });
      reply.send(updated);
    },
  );

  app.get(
    "/v1/organisations/:organisationId/vacancies/:id/sourcing",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", ...SOURCING_ROLES, "FINANCE", "CREDENTIAL_OFFICER", "SCOPE_APPROVER")] },
    async (request, reply) => {
      const { organisationId, id } = request.params as { organisationId: string; id: string };
      const vacancy = await prisma.vacancy.findUnique({ where: { id } });
      if (!vacancy || vacancy.organisationId !== organisationId) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      const state = await resolveSourcingState(prisma, id);
      reply.send({ ...serializeSourcingState(state), stages: state.stages, stageIndex: state.stageIndex });
    },
  );

  // Moves the cascade to its next stage now (e.g. the direct pool has had
  // its day; open to the panel). Audited; a no-op when the vacancy has no
  // policy or is already in its last stage.
  app.post(
    "/v1/organisations/:organisationId/vacancies/:id/sourcing/advance",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", ...SOURCING_ROLES)] },
    async (request, reply) => {
      const { organisationId, id } = request.params as { organisationId: string; id: string };
      const vacancy = await prisma.vacancy.findUnique({ where: { id } });
      if (!vacancy || vacancy.organisationId !== organisationId) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      if (vacancy.status !== VacancyStatus.SOURCING) {
        reply.code(409).send({ error: `Vacancy is ${vacancy.status}, not SOURCING` });
        return;
      }
      const state = await advanceSourcingStage(prisma, id);
      if (!state) {
        reply.code(409).send({ error: "No later sourcing stage to advance to" });
        return;
      }
      await recordAuditEvent(prisma, {
        eventType: "commercial.sourcing.advance",
        actorId: request.authUser!.id,
        actingOrgId: organisationId,
        resourceType: "Vacancy",
        resourceId: id,
        outcome: "success",
        metadata: { stage: state.stage },
      });
      reply.send(serializeSourcingState(state));
    },
  );

  // -------------------------------------------------------------------
  // Panel administration (PROCUREMENT)
  // -------------------------------------------------------------------
  app.post(
    "/v1/commercial/agencies",
    { preHandler: [app.authenticate, app.requireOrgRole(PANEL_ADMIN_ROLE)] },
    async (request, reply) => {
      const parsed = registerAgencyBody.safeParse(request.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
        return;
      }
      const { organisationId, categories, ...rest } = parsed.data;

      const organisation = await prisma.organisation.findUnique({ where: { id: organisationId } });
      if (!organisation || organisation.type !== "AGENCY") {
        reply.code(400).send({ error: "Organisation must exist and be of type AGENCY" });
        return;
      }

      try {
        const agency = await prisma.agency.create({
          data: { organisationId, categoriesJson: categories, ...rest },
          include: { organisation: true },
        });

        await recordAuditEvent(prisma, {
          eventType: "commercial.agency.register",
          actorId: request.authUser!.id,
          resourceType: "Agency",
          resourceId: agency.id,
          outcome: "success",
        });

        reply.code(201).send(serializeAgency(agency));
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          reply.code(409).send({ error: "This organisation is already on the agency panel" });
          return;
        }
        throw err;
      }
    },
  );

  app.get(
    "/v1/commercial/agencies",
    { preHandler: [app.authenticate, app.requireOrgRole(PANEL_ADMIN_ROLE, "FINANCE")] },
    async (_request, reply) => {
      const agencies = await prisma.agency.findMany({
        include: { organisation: true },
        orderBy: { organisation: { name: "asc" } },
      });
      reply.send(agencies.map(serializeAgency));
    },
  );

  app.patch(
    "/v1/commercial/agencies/:id",
    { preHandler: [app.authenticate, app.requireOrgRole(PANEL_ADMIN_ROLE)] },
    async (request, reply) => {
      const parsed = updateAgencyBody.safeParse(request.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
        return;
      }
      const { id } = request.params as { id: string };
      const existing = await prisma.agency.findUnique({ where: { id } });
      if (!existing) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      const { categories, ...rest } = parsed.data;

      const agency = await prisma.agency.update({
        where: { id },
        data: { ...rest, ...(categories ? { categoriesJson: categories } : {}) },
        include: { organisation: true },
      });

      await recordAuditEvent(prisma, {
        eventType: "commercial.agency.update",
        actorId: request.authUser!.id,
        resourceType: "Agency",
        resourceId: agency.id,
        outcome: "success",
        metadata: { panelStatus: agency.panelStatus },
      });

      reply.send(serializeAgency(agency));
    },
  );

  app.post(
    "/v1/commercial/agencies/:id/agreements",
    { preHandler: [app.authenticate, app.requireOrgRole(PANEL_ADMIN_ROLE)] },
    async (request, reply) => {
      const parsed = createAgreementBody.safeParse(request.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
        return;
      }
      const { id } = request.params as { id: string };
      const agency = await prisma.agency.findUnique({ where: { id } });
      if (!agency) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      const { terms, ...rest } = parsed.data;

      const agreement = await prisma.agencyAgreement.create({
        data: { agencyId: id, termsJson: terms as Prisma.InputJsonValue, ...rest },
      });

      await recordAuditEvent(prisma, {
        eventType: "commercial.agreement.create",
        actorId: request.authUser!.id,
        resourceType: "AgencyAgreement",
        resourceId: agreement.id,
        outcome: "success",
        // feeModel/category only — never the terms themselves in the audit
        // trail metadata, which is read more broadly than the commercial
        // compartment itself.
        metadata: { agencyId: id, feeModel: agreement.feeModel, category: agreement.category },
      });

      reply.code(201).send(agreement);
    },
  );

  app.get(
    "/v1/commercial/agencies/:id/agreements",
    { preHandler: [app.authenticate, app.requireOrgRole(PANEL_ADMIN_ROLE, "FINANCE")] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const agreements = await prisma.agencyAgreement.findMany({ where: { agencyId: id } });
      reply.send(agreements);
    },
  );

  // -------------------------------------------------------------------
  // Agency-side: browse sourcing-open vacancies, submit/withdraw proposals
  // -------------------------------------------------------------------
  app.get("/v1/commercial/agency/vacancies", { preHandler: app.authenticate }, async (request, reply) => {
    const agency = await resolveCallerAgency(request);
    if (!agency) {
      reply.code(403).send({ error: "Forbidden" });
      return;
    }
    if (agency.panelStatus !== "ELIGIBLE") {
      reply.code(403).send({ error: `This agency's panel status is ${agency.panelStatus}, not ELIGIBLE` });
      return;
    }
    const vacancies = await prisma.vacancy.findMany({
      where: { status: VacancyStatus.SOURCING },
      include: { facility: true, roleTemplate: true, organisation: true },
      orderBy: { startAt: "asc" },
    });
    // Only what this agency may actually propose into right now: the
    // cascade's current stage must admit agencies, and the agency's panel
    // categories must cover the engagement's category.
    const visible = [];
    for (const v of vacancies) {
      const category = engagementCategory(v, v.roleTemplate);
      if (!agencyCoversCategory(agency.categoriesJson, category)) continue;
      const sourcing = await resolveSourcingState(prisma, v.id);
      if (!audienceAdmits(sourcing.audience, "AGENCY")) continue;
      visible.push({
        id: v.id,
        status: v.status,
        startAt: v.startAt,
        endAt: v.endAt,
        deliveryMode: v.deliveryMode,
        category,
        sourcing: serializeSourcingState(sourcing),
        organisation: { id: v.organisation.id, name: v.organisation.name },
        facility: { id: v.facility.id, name: v.facility.name },
        roleTemplate: { id: v.roleTemplate.id, code: v.roleTemplate.code, name: v.roleTemplate.name },
      });
    }
    reply.send(visible);
  });

  app.post("/v1/commercial/agency/proposals", { preHandler: app.authenticate }, async (request, reply) => {
    const agency = await resolveCallerAgency(request);
    if (!agency) {
      reply.code(403).send({ error: "Forbidden" });
      return;
    }
    const parsed = submitProposalBody.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
      return;
    }
    if (agency.panelStatus !== "ELIGIBLE") {
      reply.code(403).send({ error: `This agency's panel status is ${agency.panelStatus}, not ELIGIBLE` });
      return;
    }
    const { vacancyId, email, representedCandidate } = parsed.data;
    const vacancy = await prisma.vacancy.findUnique({ where: { id: vacancyId }, include: { roleTemplate: true } });
    if (!vacancy) {
      reply.code(404).send({ error: "Not found" });
      return;
    }
    if (vacancy.status !== VacancyStatus.SOURCING) {
      reply.code(409).send({ error: `Vacancy is not open for candidates (status: ${vacancy.status})` });
      return;
    }
    const sourcing = await resolveSourcingState(prisma, vacancyId);
    if (!audienceAdmits(sourcing.audience, "AGENCY")) {
      reply.code(409).send({
        error: `Vacancy is in its ${sourcing.stage} sourcing stage — not open to agencies${sourcing.nextStageAt ? ` until ${sourcing.nextStageAt.toISOString()}` : ""}`,
      });
      return;
    }
    const category = engagementCategory(vacancy, vacancy.roleTemplate);
    if (!agencyCoversCategory(agency.categoriesJson, category)) {
      reply.code(403).send({ error: `This agency's panel registration does not cover the ${category} category` });
      return;
    }
    const normalisedEmail = email.trim().toLowerCase();
    const practitioner = await prisma.practitioner.findUnique({ where: { email: normalisedEmail } });
    if (!practitioner && !representedCandidate) {
      reply.code(404).send({ error: "No registered practitioner with that email — supply representedCandidate to propose them anyway" });
      return;
    }
    const consent = newConsentToken();
    try {
      const { candidate, proposal } = await prisma.$transaction(async (tx) => {
        const agreement = await findActiveAgreement(tx, agency.id, new Date(), category);
        const rateFeeSnapshotJson = agreement
          ? ({ agreementId: agreement.id, feeModel: agreement.feeModel, category: agreement.category, terms: agreement.termsJson } as Prisma.InputJsonValue)
          : Prisma.JsonNull;
        if (!practitioner) {
          // Represented identity: no Candidate yet, the proposal carries
          // what the agency vouched for and the email that will resolve it.
          const proposal = await tx.agencyProposal.create({
            data: {
              agencyId: agency.id,
              vacancyId,
              sourcingRunId: sourcing.runId,
              representedEmail: normalisedEmail,
              representedIdentityJson: { email: normalisedEmail, ...representedCandidate, registered: false } as Prisma.InputJsonValue,
              rateFeeSnapshotJson,
              consentTokenHash: consent.hash,
            },
          });
          return { candidate: null, proposal };
        }
        const candidate = await tx.candidate.upsert({
          where: { vacancyId_practitionerId: { vacancyId, practitionerId: practitioner.id } },
          create: {
            vacancyId,
            practitionerId: practitioner.id,
            sourceType: "AGENCY",
            sourceId: agency.id,
            status: CandidateStatus.AGENCY_PROPOSED,
          },
          update: { status: CandidateStatus.AGENCY_PROPOSED, sourceType: "AGENCY", sourceId: agency.id },
        });
        const proposal = await tx.agencyProposal.create({
          data: {
            agencyId: agency.id,
            vacancyId,
            sourcingRunId: sourcing.runId,
            candidateId: candidate.id,
            practitionerId: practitioner.id,
            representedEmail: normalisedEmail,
            representedIdentityJson: { email: practitioner.email, displayName: practitioner.displayName, registered: true },
            rateFeeSnapshotJson,
            consentTokenHash: consent.hash,
          },
        });
        return { candidate, proposal };
      });
      // The candidate's own say: a link to confirm or decline being put
      // forward, sent to the address the agency gave. Not load-bearing —
      // the proposal stands as unconfirmed until they answer — but it is
      // what makes "represented" rest on more than the agency's word.
      if (env.doctorWebUrl) {
        const agencyOrg = await prisma.organisation.findUnique({ where: { id: agency.organisationId } });
        notifyInBackground(prisma, {
          to: normalisedEmail,
          practitionerId: practitioner?.id,
          subject: `${agencyOrg?.name ?? "An agency"} has put you forward for a shift`,
          body: `${agencyOrg?.name ?? "An agency"} has proposed you to ${vacancy.organisationId ? "a health service" : ""} for ${vacancy.roleTemplate.name} (${vacancy.startAt.toLocaleString("en-AU", { timeZone: "Australia/Adelaide" })}).\n\nIf you agreed to this, confirm here; if you did not, decline and the proposal is withdrawn:\n${env.doctorWebUrl}/represented/${consent.token}\n\nNothing else happens until the health service assesses and selects a candidate.`,
          resourceType: "AgencyProposal",
          resourceId: proposal.id,
          actorId: request.authUser!.id,
        });
      }
      await recordAuditEvent(prisma, {
        eventType: "commercial.proposal.submit",
        actorId: request.authUser!.id,
        resourceType: "AgencyProposal",
        resourceId: proposal.id,
        outcome: "success",
        metadata: { vacancyId, candidateId: candidate?.id ?? null, represented: !candidate, category },
      });
      reply.code(201).send({
        id: proposal.id,
        candidateId: candidate?.id ?? null,
        registered: !!candidate,
        status: proposal.status,
        submittedAt: proposal.submittedAt,
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        reply.code(409).send({ error: "A proposal already exists for this candidate on this vacancy" });
        return;
      }
      throw err;
    }
  });

  app.get("/v1/commercial/agency/proposals", { preHandler: app.authenticate }, async (request, reply) => {
    const agency = await resolveCallerAgency(request);
    if (!agency) {
      reply.code(403).send({ error: "Forbidden" });
      return;
    }
    const proposals = await prisma.agencyProposal.findMany({
      where: { agencyId: agency.id },
      include: {
        candidate: true,
        vacancy: { include: { facility: true, roleTemplate: true } },
      },
      orderBy: { submittedAt: "desc" },
    });
    // Never the other agencies' terms — this is already scoped to the
    // caller's own agencyId, but the point is worth keeping explicit here:
    // this is the one list endpoint an agency can call, and it only ever
    // returns rows this agency itself submitted.
    reply.send(
      proposals.map((p) => ({
        id: p.id,
        status: p.status,
        submittedAt: p.submittedAt,
        representedIdentity: p.representedIdentityJson,
        rateFeeSnapshot: p.rateFeeSnapshotJson,
        // Null until a represented candidate registers.
        candidateStatus: p.candidate?.status ?? null,
        registered: !!p.candidate,
        consent: { status: p.consentStatus, respondedAt: p.consentRespondedAt },
        vacancy: p.vacancy
          ? {
              id: p.vacancy.id,
              status: p.vacancy.status,
              startAt: p.vacancy.startAt,
              endAt: p.vacancy.endAt,
              facility: p.vacancy.facility.name,
              roleTemplate: p.vacancy.roleTemplate.name,
            }
          : null,
      })),
    );
  });

  app.post(
    "/v1/commercial/agency/proposals/:id/withdraw",
    { preHandler: app.authenticate },
    async (request, reply) => {
      const agency = await resolveCallerAgency(request);
      if (!agency) {
        reply.code(403).send({ error: "Forbidden" });
        return;
      }
      const { id } = request.params as { id: string };
      const proposal = await prisma.agencyProposal.findUnique({ where: { id } });
      if (!proposal || proposal.agencyId !== agency.id) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      if (proposal.status !== AgencyProposalStatus.SUBMITTED) {
        reply.code(409).send({ error: `Proposal is ${proposal.status}, not SUBMITTED` });
        return;
      }

      await prisma.$transaction([
        prisma.agencyProposal.update({ where: { id }, data: { status: AgencyProposalStatus.WITHDRAWN } }),
        ...(proposal.candidateId
          ? [prisma.candidate.update({ where: { id: proposal.candidateId }, data: { status: CandidateStatus.WITHDRAWN } })]
          : []),
      ]);

      await recordAuditEvent(prisma, {
        eventType: "commercial.proposal.withdraw",
        actorId: request.authUser!.id,
        resourceType: "AgencyProposal",
        resourceId: id,
        outcome: "success",
      });

      reply.code(204).send();
    },
  );

  // -------------------------------------------------------------------
  // Staff-side: review agency proposals for a vacancy, decline one
  // (accepting happens by assessing + selecting the same candidate
  // through modules/exchange — see that module's select handler, which
  // snapshots the agency's commercial terms onto the resulting Booking)
  // -------------------------------------------------------------------
  app.get(
    "/v1/organisations/:organisationId/vacancies/:id/agency-proposals",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", ...STAFF_COMMERCIAL_READ_ROLES)] },
    async (request, reply) => {
      const { organisationId, id } = request.params as { organisationId: string; id: string };
      const vacancy = await prisma.vacancy.findUnique({ where: { id } });
      if (!vacancy || vacancy.organisationId !== organisationId) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      const proposals = await prisma.agencyProposal.findMany({
        where: { OR: [{ vacancyId: id }, { candidate: { vacancyId: id } }] },
        include: { agency: { include: { organisation: true } }, candidate: true },
        orderBy: { submittedAt: "asc" },
      });
      reply.send(
        proposals.map((p) => ({
          id: p.id,
          status: p.status,
          submittedAt: p.submittedAt,
          candidateId: p.candidateId,
          // A represented candidate who has not registered yet has no
          // Candidate row and cannot be assessed or selected until they do.
          registered: !!p.candidate,
          candidateStatus: p.candidate?.status ?? null,
          consent: { status: p.consentStatus, respondedAt: p.consentRespondedAt },
          agencyName: p.agency.organisation.name,
          representedIdentity: p.representedIdentityJson,
          rateFeeSnapshot: p.rateFeeSnapshotJson,
        })),
      );
    },
  );

  app.post(
    "/v1/organisations/:organisationId/vacancies/:id/agency-proposals/:proposalId/decline",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", WORKFORCE_ROLE)] },
    async (request, reply) => {
      const { organisationId, id, proposalId } = request.params as {
        organisationId: string;
        id: string;
        proposalId: string;
      };
      const vacancy = await prisma.vacancy.findUnique({ where: { id } });
      if (!vacancy || vacancy.organisationId !== organisationId) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      const proposal = await prisma.agencyProposal.findUnique({ where: { id: proposalId } });
      if (!proposal) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      const candidate = proposal.candidateId ? await prisma.candidate.findUnique({ where: { id: proposal.candidateId } }) : null;
      const belongs = candidate ? candidate.vacancyId === id : proposal.vacancyId === id;
      if (!belongs) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      if (proposal.status !== AgencyProposalStatus.SUBMITTED) {
        reply.code(409).send({ error: `Proposal is ${proposal.status}, not SUBMITTED` });
        return;
      }
      await prisma.$transaction([
        prisma.agencyProposal.update({ where: { id: proposalId }, data: { status: AgencyProposalStatus.DECLINED } }),
        ...(candidate ? [prisma.candidate.update({ where: { id: candidate.id }, data: { status: CandidateStatus.DECLINED } })] : []),
      ]);

      await recordAuditEvent(prisma, {
        eventType: "commercial.proposal.decline",
        actorId: request.authUser!.id,
        actingOrgId: organisationId,
        resourceType: "AgencyProposal",
        resourceId: proposalId,
        outcome: "success",
      });

      reply.code(204).send();
    },
  );

  // -------------------------------------------------------------------
  // Sourcing exceptions (PROCUREMENT, org-scoped to the vacancy's org)
  // -------------------------------------------------------------------
  app.post(
    "/v1/organisations/:organisationId/vacancies/:id/sourcing-exceptions",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", PANEL_ADMIN_ROLE)] },
    async (request, reply) => {
      const parsed = sourcingExceptionBody.safeParse(request.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
        return;
      }
      const { organisationId, id } = request.params as { organisationId: string; id: string };
      const vacancy = await prisma.vacancy.findUnique({ where: { id } });
      if (!vacancy || vacancy.organisationId !== organisationId) {
        reply.code(404).send({ error: "Not found" });
        return;
      }

      const exception = await prisma.sourcingException.create({
        data: { vacancyId: id, approvedBy: request.authUser!.id, ...parsed.data },
      });

      await recordAuditEvent(prisma, {
        eventType: "commercial.sourcing-exception.record",
        actorId: request.authUser!.id,
        actingOrgId: organisationId,
        resourceType: "SourcingException",
        resourceId: exception.id,
        outcome: "success",
        metadata: { vacancyId: id, reason: exception.reason },
      });

      reply.code(201).send(exception);
    },
  );

  app.get(
    "/v1/organisations/:organisationId/vacancies/:id/sourcing-exceptions",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", ...STAFF_COMMERCIAL_READ_ROLES)] },
    async (request, reply) => {
      const { organisationId, id } = request.params as { organisationId: string; id: string };
      const vacancy = await prisma.vacancy.findUnique({ where: { id } });
      if (!vacancy || vacancy.organisationId !== organisationId) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      const exceptions = await prisma.sourcingException.findMany({
        where: { vacancyId: id },
        orderBy: { createdAt: "desc" },
      });
      reply.send(exceptions);
    },
  );

  // -------------------------------------------------------------------
  // Placements (v0.3 addendum §3 — the aggregate above Booking for
  // non-contiguous block/on-call engagements)
  // -------------------------------------------------------------------
  app.post(
    "/v1/organisations/:organisationId/placements",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", WORKFORCE_ROLE)] },
    async (request, reply) => {
      const parsed = createPlacementBody.safeParse(request.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "Invalid request", details: parsed.error.flatten() });
        return;
      }
      const { organisationId } = request.params as { organisationId: string };
      const { roleTemplateId, practitionerId, ...rest } = parsed.data;

      const roleTemplate = await prisma.roleTemplate.findUnique({ where: { id: roleTemplateId } });
      if (!roleTemplate || roleTemplate.ownerOrgId !== organisationId) {
        reply.code(400).send({ error: "Unknown role template for this organisation" });
        return;
      }
      const practitioner = await prisma.practitioner.findUnique({ where: { id: practitionerId } });
      if (!practitioner) {
        reply.code(400).send({ error: "Unknown practitioner" });
        return;
      }

      const placement = await prisma.placement.create({
        data: { organisationId, roleTemplateId, practitionerId, ...rest },
      });

      await recordAuditEvent(prisma, {
        eventType: "commercial.placement.create",
        actorId: request.authUser!.id,
        actingOrgId: organisationId,
        resourceType: "Placement",
        resourceId: placement.id,
        outcome: "success",
      });

      reply.code(201).send(placement);
    },
  );

  app.get(
    "/v1/organisations/:organisationId/placements",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", ...STAFF_COMMERCIAL_READ_ROLES)] },
    async (request, reply) => {
      const { organisationId } = request.params as { organisationId: string };
      const placements = await prisma.placement.findMany({
        where: { organisationId },
        include: { practitioner: true, bookings: true },
        orderBy: { startDate: "desc" },
      });
      reply.send(
        placements.map((p) => ({
          id: p.id,
          status: p.status,
          startDate: p.startDate,
          endDate: p.endDate,
          roleTemplateId: p.roleTemplateId,
          practitioner: { id: p.practitioner.id, displayName: p.practitioner.displayName, email: p.practitioner.email },
          bookingCount: p.bookings.length,
        })),
      );
    },
  );

  app.get(
    "/v1/organisations/:organisationId/placements/:id",
    { preHandler: [app.authenticate, app.requireOrgRoleAtParam("organisationId", ...STAFF_COMMERCIAL_READ_ROLES)] },
    async (request, reply) => {
      const { organisationId, id } = request.params as { organisationId: string; id: string };
      const placement = await prisma.placement.findUnique({
        where: { id },
        include: { practitioner: true, bookings: { include: { vacancy: true } } },
      });
      if (!placement || placement.organisationId !== organisationId) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      reply.send({
        id: placement.id,
        status: placement.status,
        startDate: placement.startDate,
        endDate: placement.endDate,
        roleTemplateId: placement.roleTemplateId,
        practitioner: {
          id: placement.practitioner.id,
          displayName: placement.practitioner.displayName,
          email: placement.practitioner.email,
        },
        bookings: placement.bookings.map((b) => ({
          id: b.id,
          status: b.status,
          vacancyId: b.vacancyId,
          startAt: b.vacancy.startAt,
          endAt: b.vacancy.endAt,
        })),
      });
    },
  );
}
