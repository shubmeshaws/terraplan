-- Cloud accounts connected through Admin → Integration.
-- Stores the resource names Terraplan provisioned; secret access keys are never stored.

-- CreateTable
CREATE TABLE "CloudAccount" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'aws',
    "accountId" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "accessKeyId" TEXT NOT NULL,
    "principalArn" TEXT,
    "roleName" TEXT NOT NULL,
    "roleArn" TEXT NOT NULL,
    "stateBucket" TEXT NOT NULL,
    "lockTable" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "connectedById" TEXT,
    "connectedByEmail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CloudAccount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CloudAccount_provider_accountId_key" ON "CloudAccount"("provider", "accountId");
