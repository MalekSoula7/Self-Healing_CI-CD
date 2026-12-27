-- CreateEnum
CREATE TYPE "PrOutcome" AS ENUM ('MERGED', 'CLOSED');

-- AlterTable
ALTER TABLE "HealAttempt" ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "outcome" "PrOutcome";
