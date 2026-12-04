import type { Prisma, PrismaClient } from "@prisma/client";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * The fee agreement that governs an engagement: in its effective window
 * at `at`, and matched on category. An agreement whose category equals
 * the engagement's wins; an agreement with no category is the agency's
 * general terms and applies when nothing more specific does; an
 * agreement for a *different* category never applies. With no category
 * on the engagement (role template and vacancy both unset), only the
 * general terms can match.
 */
export async function findActiveAgreement(db: Db, agencyId: string, at: Date, category: string | null = null) {
  const agreements = await db.agencyAgreement.findMany({ where: { agencyId } });
  const live = agreements.filter(
    (a) => (!a.effectiveFrom || a.effectiveFrom <= at) && (!a.effectiveTo || a.effectiveTo >= at),
  );
  const wanted = category ? category.trim().toUpperCase() : null;
  const specific = wanted ? live.find((a) => a.category && a.category.trim().toUpperCase() === wanted) : undefined;
  return specific ?? live.find((a) => !a.category) ?? null;
}

// Whether an agency's panel registration covers a category. An agency
// with no categories listed is on the panel for everything.
export function agencyCoversCategory(categoriesJson: unknown, category: string | null): boolean {
  if (!category) return true;
  const list = Array.isArray(categoriesJson) ? categoriesJson.map((c) => String(c).trim().toUpperCase()) : [];
  return list.length === 0 || list.includes(category.trim().toUpperCase());
}

// Vacancy category, falling back to its role template's.
export function engagementCategory(vacancy: { category: string | null }, roleTemplate: { category: string | null } | null): string | null {
  return vacancy.category ?? roleTemplate?.category ?? null;
}
