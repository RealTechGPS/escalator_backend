-- CreateEnum
CREATE TYPE "CommandType" AS ENUM ('DEVICE_STATUS', 'CAMERA_TEMP_URL');

-- CreateEnum
CREATE TYPE "CommandStatus" AS ENUM ('PENDING', 'RECEIVED', 'ACCEPTED', 'PROCESSING', 'SUCCESS', 'REJECTED', 'FAILED', 'EXPIRED', 'TIMEOUT');

-- AlterEnum
BEGIN;
CREATE TYPE "AlertType_new" AS ENUM ('RUNNING_EMPTY', 'PERSON_WAITING_IDLE', 'ESCALATOR_USED_AS_STAIRS', 'WALKING_DURING_MAINTENANCE', 'LIFT_EMERGENCY', 'MAINTENANCE_DETECTED', 'OTHER');
ALTER TABLE "Alert" ALTER COLUMN "type" TYPE "AlertType_new" USING ("type"::text::"AlertType_new");
ALTER TYPE "AlertType" RENAME TO "AlertType_old";
ALTER TYPE "AlertType_new" RENAME TO "AlertType";
DROP TYPE "public"."AlertType_old";
COMMIT;

-- DropIndex
DROP INDEX "Alert_externalId_key";

-- AlterTable
ALTER TABLE "Alert" DROP COLUMN "externalId",
DROP COLUMN "videoUrl",
ADD COLUMN     "eventId" TEXT NOT NULL,
ADD COLUMN     "imagePath" TEXT,
ADD COLUMN     "notifiedAt" TIMESTAMP(3),
ADD COLUMN     "operatingMode" TEXT,
ADD COLUMN     "scenario" INTEGER NOT NULL,
ADD COLUMN     "title" TEXT,
ADD COLUMN     "videoPath" TEXT;

-- AlterTable
ALTER TABLE "Device" ADD COLUMN     "lastHealth" JSONB,
ADD COLUMN     "lastHealthAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Place" ADD COLUMN     "maintenanceSince" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "emailNotificationEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "emails" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "mobile" TEXT,
ADD COLUMN     "smsNotificationEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "DeviceCommand" (
    "id" SERIAL NOT NULL,
    "requestId" TEXT NOT NULL,
    "deviceId" INTEGER NOT NULL,
    "command" "CommandType" NOT NULL,
    "status" "CommandStatus" NOT NULL DEFAULT 'PENDING',
    "step" TEXT,
    "errorCode" TEXT,
    "result" JSONB,
    "requestedById" INTEGER NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "respondedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "deadlineAt" TIMESTAMP(3),

    CONSTRAINT "DeviceCommand_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FcmToken" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "token" TEXT NOT NULL,
    "platform" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FcmToken_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DeviceCommand_requestId_key" ON "DeviceCommand"("requestId");

-- CreateIndex
CREATE INDEX "DeviceCommand_deviceId_requestedAt_idx" ON "DeviceCommand"("deviceId", "requestedAt");

-- CreateIndex
CREATE INDEX "DeviceCommand_status_deadlineAt_idx" ON "DeviceCommand"("status", "deadlineAt");

-- CreateIndex
CREATE UNIQUE INDEX "FcmToken_token_key" ON "FcmToken"("token");

-- CreateIndex
CREATE INDEX "FcmToken_userId_idx" ON "FcmToken"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "Alert_deviceId_eventId_key" ON "Alert"("deviceId", "eventId");

-- AddForeignKey
ALTER TABLE "DeviceCommand" ADD CONSTRAINT "DeviceCommand_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeviceCommand" ADD CONSTRAINT "DeviceCommand_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FcmToken" ADD CONSTRAINT "FcmToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
