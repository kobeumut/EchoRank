-- Marketing Hub: agent runs, tasks (DAG + delegation), event log / handoffs, human approvals.
-- CreateTable
CREATE TABLE "MarketingRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "siteId" TEXT NOT NULL,
    "goal" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'orchestrate',
    "status" TEXT NOT NULL DEFAULT 'planning',
    "entryAgent" TEXT,
    "options" JSONB,
    "ledger" JSONB,
    "llmCalls" INTEGER NOT NULL DEFAULT 0,
    "summary" TEXT,
    "error" TEXT,
    "leaseUntil" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "finishedAt" DATETIME,
    CONSTRAINT "MarketingRun_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MarketingTask" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "runId" TEXT NOT NULL,
    "parentId" TEXT,
    "key" TEXT NOT NULL,
    "agent" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "instructions" TEXT NOT NULL,
    "dependsOn" JSONB,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "depth" INTEGER NOT NULL DEFAULT 0,
    "requiresApproval" BOOLEAN NOT NULL DEFAULT false,
    "handoffs" JSONB,
    "feedback" JSONB,
    "revisions" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "output" TEXT,
    "outputSummary" TEXT,
    "error" TEXT,
    "modelId" TEXT,
    "leaseUntil" DATETIME,
    "notBefore" DATETIME,
    "startedAt" DATETIME,
    "finishedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "MarketingTask_runId_fkey" FOREIGN KEY ("runId") REFERENCES "MarketingRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MarketingEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "runId" TEXT NOT NULL,
    "taskId" TEXT,
    "type" TEXT NOT NULL,
    "fromAgent" TEXT,
    "toAgent" TEXT,
    "message" TEXT,
    "payload" JSONB,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MarketingEvent_runId_fkey" FOREIGN KEY ("runId") REFERENCES "MarketingRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MarketingApproval" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "runId" TEXT NOT NULL,
    "taskId" TEXT,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "question" TEXT,
    "comment" TEXT,
    "decidedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MarketingApproval_runId_fkey" FOREIGN KEY ("runId") REFERENCES "MarketingRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "MarketingRun_siteId_createdAt_idx" ON "MarketingRun"("siteId", "createdAt");

-- CreateIndex
CREATE INDEX "MarketingRun_status_updatedAt_idx" ON "MarketingRun"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "MarketingTask_runId_status_idx" ON "MarketingTask"("runId", "status");

-- CreateIndex
CREATE INDEX "MarketingTask_status_leaseUntil_idx" ON "MarketingTask"("status", "leaseUntil");

-- CreateIndex
CREATE UNIQUE INDEX "MarketingTask_runId_key_key" ON "MarketingTask"("runId", "key");

-- CreateIndex
CREATE INDEX "MarketingEvent_runId_createdAt_idx" ON "MarketingEvent"("runId", "createdAt");

-- CreateIndex
CREATE INDEX "MarketingApproval_runId_status_idx" ON "MarketingApproval"("runId", "status");

