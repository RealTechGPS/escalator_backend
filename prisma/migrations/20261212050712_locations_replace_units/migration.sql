-- CreateEnum
CREATE TYPE "PlaceType" AS ENUM ('LIFT', 'ESCALATOR');

-- CreateEnum
CREATE TYPE "PlaceStatus" AS ENUM ('UNKNOWN', 'WORKING', 'NOT_WORKING');

-- DropForeignKey
ALTER TABLE "Alert" DROP CONSTRAINT "Alert_unitId_fkey";

-- DropForeignKey
ALTER TABLE "DeviceAssignment" DROP CONSTRAINT "DeviceAssignment_unitId_fkey";

-- DropForeignKey
ALTER TABLE "Unit" DROP CONSTRAINT "Unit_placeId_fkey";

-- DropIndex
DROP INDEX "Alert_unitId_occurredAt_idx";

-- DropIndex
DROP INDEX "DeviceAssignment_unitId_returnedAt_idx";

-- AlterTable
ALTER TABLE "Alert" DROP COLUMN "unitId";

-- AlterTable
ALTER TABLE "DeviceAssignment" DROP COLUMN "unitId",
ADD COLUMN     "placeId" INTEGER NOT NULL;

-- AlterTable
ALTER TABLE "Place" ADD COLUMN     "status" "PlaceStatus" NOT NULL DEFAULT 'UNKNOWN',
ADD COLUMN     "type" "PlaceType" NOT NULL,
ADD COLUMN     "underMaintenance" BOOLEAN NOT NULL DEFAULT false;

-- DropTable
DROP TABLE "Unit";

-- DropEnum
DROP TYPE "UnitStatus";

-- DropEnum
DROP TYPE "UnitType";

-- CreateIndex
CREATE INDEX "DeviceAssignment_placeId_returnedAt_idx" ON "DeviceAssignment"("placeId", "returnedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Place_orgId_name_key" ON "Place"("orgId", "name");

-- AddForeignKey
ALTER TABLE "DeviceAssignment" ADD CONSTRAINT "DeviceAssignment_placeId_fkey" FOREIGN KEY ("placeId") REFERENCES "Place"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
