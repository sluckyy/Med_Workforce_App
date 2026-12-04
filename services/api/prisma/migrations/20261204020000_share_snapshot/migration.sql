-- Immutable snapshot of a share's contents, taken at creation
ALTER TABLE "CredentialShare" ADD COLUMN "snapshotJson" JSONB;
ALTER TABLE "CredentialShare" ADD COLUMN "snapshotAt" TIMESTAMP(3);
