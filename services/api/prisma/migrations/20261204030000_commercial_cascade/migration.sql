-- Engagement category for agreement / agency matching
ALTER TABLE "RoleTemplate" ADD COLUMN "category" TEXT;
ALTER TABLE "Vacancy" ADD COLUMN "category" TEXT;

-- Agency proposals for candidates who are not yet registered practitioners
ALTER TABLE "AgencyProposal" ALTER COLUMN "candidateId" DROP NOT NULL;
ALTER TABLE "AgencyProposal" ADD COLUMN "vacancyId" TEXT;
ALTER TABLE "AgencyProposal" ADD COLUMN "representedEmail" TEXT;
ALTER TABLE "AgencyProposal" ADD CONSTRAINT "AgencyProposal_vacancyId_fkey" FOREIGN KEY ("vacancyId") REFERENCES "Vacancy"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "AgencyProposal_vacancyId_idx" ON "AgencyProposal"("vacancyId");
CREATE INDEX "AgencyProposal_representedEmail_idx" ON "AgencyProposal"("representedEmail");

-- Backfill the vacancy from the candidate for existing proposals
UPDATE "AgencyProposal" p SET "vacancyId" = c."vacancyId" FROM "Candidate" c WHERE p."candidateId" = c.id AND p."vacancyId" IS NULL;
