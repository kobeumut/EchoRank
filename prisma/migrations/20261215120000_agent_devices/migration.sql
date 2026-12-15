-- CreateTable
CREATE TABLE "AgentDevice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "hostname" TEXT,
    "platform" TEXT,
    "daemonVersion" TEXT,
    "capabilities" JSONB,
    "lastSeenAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "AgentJob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deviceId" TEXT NOT NULL,
    "cli" TEXT NOT NULL,
    "via" TEXT NOT NULL DEFAULT 'direct',
    "model" TEXT,
    "multicaAgentId" TEXT,
    "prompt" TEXT NOT NULL,
    "timeoutMs" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "result" JSONB,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" DATETIME,
    "finishedAt" DATETIME,
    "expiresAt" DATETIME NOT NULL,
    CONSTRAINT "AgentJob_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "AgentDevice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentDevice_hash_key" ON "AgentDevice"("hash");

-- CreateIndex
CREATE INDEX "AgentJob_deviceId_status_createdAt_idx" ON "AgentJob"("deviceId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "AgentJob_expiresAt_idx" ON "AgentJob"("expiresAt");
