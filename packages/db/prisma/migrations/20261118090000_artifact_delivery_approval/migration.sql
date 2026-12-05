-- AlterTable
ALTER TABLE "artifacts" ADD COLUMN     "deliveryApprovedAt" TIMESTAMP(3),
ADD COLUMN     "deliveryApprovedBy" TEXT;
