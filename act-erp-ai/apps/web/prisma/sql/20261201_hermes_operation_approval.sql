-- Additive. Older application versions can keep serving while this table exists.
CREATE TABLE IF NOT EXISTS "HermesOperationApproval" (
  "id" UUID PRIMARY KEY,
  "operation" TEXT NOT NULL,
  "targetId" TEXT NOT NULL,
  "intent" TEXT NOT NULL,
  "expectedUpdatedAt" TIMESTAMP(3),
  "approvedById" UUID NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3)
);
ALTER TABLE "HermesOperationApproval" ADD COLUMN IF NOT EXISTS "reason" TEXT;
ALTER TABLE "HermesOperationApproval" ADD COLUMN IF NOT EXISTS "inputDigest" TEXT;
CREATE TABLE IF NOT EXISTS "HermesApprovalRequest" (
  "id" UUID PRIMARY KEY,
  "operation" TEXT NOT NULL,
  "targetId" TEXT NOT NULL,
  "intent" TEXT NOT NULL,
  "input" JSONB NOT NULL,
  "inputDigest" TEXT NOT NULL,
  "expectedUpdatedAt" TIMESTAMP(3),
  "summary" TEXT,
  "credentialId" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "decidedById" UUID,
  "decidedAt" TIMESTAMP(3),
  "approvalId" UUID
);
CREATE INDEX IF NOT EXISTS "HermesApprovalRequest_status_expiresAt_idx" ON "HermesApprovalRequest" ("status", "expiresAt");
