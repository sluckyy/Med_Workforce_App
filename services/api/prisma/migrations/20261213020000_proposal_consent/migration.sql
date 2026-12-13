CREATE TYPE "ProposalConsentStatus" AS ENUM ('PENDING', 'CONFIRMED', 'DECLINED');
ALTER TABLE "AgencyProposal" ADD COLUMN "consentStatus" "ProposalConsentStatus" NOT NULL DEFAULT 'PENDING';
ALTER TABLE "AgencyProposal" ADD COLUMN "consentTokenHash" TEXT;
ALTER TABLE "AgencyProposal" ADD COLUMN "consentRespondedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "AgencyProposal_consentTokenHash_key" ON "AgencyProposal"("consentTokenHash");
