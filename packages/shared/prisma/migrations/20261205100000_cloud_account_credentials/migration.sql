-- Keep the connecting IAM user's keys (AES-GCM ciphertext) so the runner can
-- assume the account's role for each run.

-- AlterTable
ALTER TABLE "CloudAccount" ADD COLUMN "credentialsCiphertext" TEXT;
