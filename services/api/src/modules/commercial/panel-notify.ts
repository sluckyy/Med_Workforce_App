import type { PrismaClient } from "@prisma/client";
import { env } from "../../config/env.js";
import { notifyInBackground } from "../notifications/index.js";
import { agencyCoversCategory, engagementCategory } from "./agreements.js";

/**
 * Tells the panel when a vacancy opens to agencies: every ELIGIBLE agency
 * whose categories cover the engagement, through its AGENCY_USER accounts.
 * Called by the cascade when a stage admitting agencies is entered — on
 * open, on a timed roll-forward, or on a staff advance — and recorded on
 * that stage's history entry so it goes once per stage. Never load-bearing:
 * the portal lists the vacancy regardless of whether the email arrived.
 */
export async function notifyPanelOfOpenStage(prisma: PrismaClient, vacancyId: string, stage: string): Promise<number> {
  const vacancy = await prisma.vacancy.findUnique({
    where: { id: vacancyId },
    include: { roleTemplate: true, facility: true, organisation: true },
  });
  if (!vacancy) return 0;
  const category = engagementCategory(vacancy, vacancy.roleTemplate);
  const agencies = await prisma.agency.findMany({ where: { panelStatus: "ELIGIBLE" }, include: { organisation: true } });
  const eligible = agencies.filter((a) => agencyCoversCategory(a.categoriesJson, category));
  if (eligible.length === 0) return 0;
  const users = await prisma.organisationMembership.findMany({
    where: { role: "AGENCY_USER", status: "ACTIVE", organisationId: { in: eligible.map((a) => a.organisationId) } },
    include: { user: true },
  });
  const when = `${vacancy.startAt.toLocaleString("en-AU", { timeZone: "Australia/Adelaide" })} – ${vacancy.endAt.toLocaleString("en-AU", { timeZone: "Australia/Adelaide" })}`;
  const portal = env.hospitalWebUrl ? `\n\nAgency portal: ${env.hospitalWebUrl}/agency-portal` : "";
  for (const m of users) {
    notifyInBackground(prisma, {
      to: m.user.email,
      subject: `Vacancy open to the panel: ${vacancy.roleTemplate.name} at ${vacancy.facility.name}`,
      body: `${vacancy.organisation.name} has opened a vacancy to panel agencies (${stage}).\n\nRole: ${vacancy.roleTemplate.name}\nFacility: ${vacancy.facility.name}\nWhen: ${when}${category ? `\nCategory: ${category}` : ""}${portal}`,
      resourceType: "Vacancy",
      resourceId: vacancy.id,
      actorId: "system",
    });
  }
  return users.length;
}
