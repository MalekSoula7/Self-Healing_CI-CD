-- AlterEnum
ALTER TYPE "AttemptStatus" ADD VALUE 'AWAITING_APPROVAL';

-- AlterTable
ALTER TABLE "HealAttempt" ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "approvedById" TEXT,
ADD COLUMN     "reviewDiff" TEXT;
