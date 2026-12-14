-- CreateTable
CREATE TABLE "Product" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "siteId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'cosmetic',
    "gtin" TEXT,
    "sku" TEXT,
    "name" TEXT NOT NULL,
    "brand" TEXT,
    "brandKey" TEXT,
    "sizeValue" REAL,
    "sizeUnit" TEXT,
    "fields" JSONB,
    "metaTitle" TEXT,
    "metaDescription" TEXT,
    "descriptionHash" TEXT,
    "contentHash" TEXT,
    "rulesVersion" TEXT,
    "findings" JSONB,
    "score" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'active',
    "statusCode" INTEGER,
    "lastError" TEXT,
    "sitemapLastmod" DATETIME,
    "firstSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastFetchedAt" DATETIME,
    "lastCheckedAt" DATETIME,
    "nextCheckAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "compareOptOut" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "Product_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "CatalogState" (
    "siteId" TEXT NOT NULL PRIMARY KEY,
    "sitemapEtag" TEXT,
    "sitemapLastModified" TEXT,
    "lastDiscoveryAt" DATETIME,
    "lastRps" REAL,
    "lastWindowStats" JSONB,
    "lastSiteAuditAt" DATETIME,
    "lastDailyDigestAt" DATETIME,
    "lastWeeklyDigestAt" DATETIME,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "CatalogState_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "BrandSource" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "siteId" TEXT NOT NULL,
    "brandKey" TEXT NOT NULL,
    "brandName" TEXT NOT NULL,
    "aliases" JSONB,
    "productCount" INTEGER NOT NULL DEFAULT 0,
    "kinds" JSONB,
    "gs1Prefixes" JSONB,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "selected" BOOLEAN NOT NULL DEFAULT false,
    "compareEvery" TEXT NOT NULL DEFAULT 'weekly',
    "discoveryStatus" TEXT NOT NULL DEFAULT 'pending',
    "officialDomain" TEXT,
    "candidates" JSONB,
    "domainConfidence" REAL,
    "sitemapUrl" TEXT,
    "profile" JSONB,
    "robotsOk" BOOLEAN,
    "lastDiscoveredAt" DATETIME,
    "lastIndexedAt" DATETIME,
    "lastComparedAt" DATETIME,
    "nextCompareAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "BrandSource_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "BrandProduct" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "brandSourceId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "name" TEXT,
    "gtins" JSONB,
    "sizes" JSONB,
    "data" JSONB,
    "contentHash" TEXT,
    "fetchedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BrandProduct_brandSourceId_fkey" FOREIGN KEY ("brandSourceId") REFERENCES "BrandSource" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ManufacturerMatch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "productId" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "confidence" REAL NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'suggested',
    "sourceHash" TEXT,
    "extracted" JSONB,
    "fetchedAt" DATETIME,
    "comparedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ManufacturerMatch_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ProductDiscrepancy" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "productId" TEXT NOT NULL,
    "matchId" TEXT,
    "field" TEXT NOT NULL,
    "siteValue" TEXT,
    "sourceValue" TEXT,
    "severity" TEXT NOT NULL,
    "evidence" JSONB,
    "status" TEXT NOT NULL DEFAULT 'open',
    "fingerprint" TEXT NOT NULL,
    "actionItemId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ProductDiscrepancy_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ComplianceLookup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "siteId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "query" TEXT NOT NULL,
    "result" JSONB,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ComplianceLookup_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "MonitorRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "siteId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "trigger" TEXT NOT NULL DEFAULT 'schedule',
    "leaseUntil" DATETIME NOT NULL,
    "windowId" TEXT,
    "stats" JSONB,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME,
    CONSTRAINT "MonitorRun_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "siteId" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT,
    "dedupKey" TEXT,
    "actionItemIds" JSONB,
    "link" TEXT,
    "deliverAfter" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveredAt" DATETIME,
    "deliveries" JSONB,
    "readAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Notification_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "TaskLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "actionItemId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "stackId" INTEGER NOT NULL,
    "taskId" INTEGER NOT NULL,
    "taskUrl" TEXT,
    "remoteState" JSONB,
    "verifyAfter" DATETIME,
    "verifyAttempts" INTEGER NOT NULL DEFAULT 0,
    "syncedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "TaskLink_actionItemId_fkey" FOREIGN KEY ("actionItemId") REFERENCES "ActionItem" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "Product_siteId_gtin_idx" ON "Product"("siteId", "gtin");

-- CreateIndex
CREATE INDEX "Product_siteId_brandKey_idx" ON "Product"("siteId", "brandKey");

-- CreateIndex
CREATE INDEX "Product_siteId_status_nextCheckAt_idx" ON "Product"("siteId", "status", "nextCheckAt");

-- CreateIndex
CREATE UNIQUE INDEX "Product_siteId_url_key" ON "Product"("siteId", "url");

-- CreateIndex
CREATE INDEX "BrandSource_siteId_selected_nextCompareAt_idx" ON "BrandSource"("siteId", "selected", "nextCompareAt");

-- CreateIndex
CREATE UNIQUE INDEX "BrandSource_siteId_brandKey_key" ON "BrandSource"("siteId", "brandKey");

-- CreateIndex
CREATE UNIQUE INDEX "BrandProduct_brandSourceId_url_key" ON "BrandProduct"("brandSourceId", "url");

-- CreateIndex
CREATE UNIQUE INDEX "ManufacturerMatch_productId_sourceUrl_key" ON "ManufacturerMatch"("productId", "sourceUrl");

-- CreateIndex
CREATE UNIQUE INDEX "ProductDiscrepancy_productId_fingerprint_key" ON "ProductDiscrepancy"("productId", "fingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "ComplianceLookup_siteId_provider_fingerprint_key" ON "ComplianceLookup"("siteId", "provider", "fingerprint");

-- CreateIndex
CREATE INDEX "MonitorRun_siteId_kind_createdAt_idx" ON "MonitorRun"("siteId", "kind", "createdAt");

-- CreateIndex
CREATE INDEX "MonitorRun_siteId_kind_status_idx" ON "MonitorRun"("siteId", "kind", "status");

-- CreateIndex
CREATE INDEX "Notification_siteId_createdAt_idx" ON "Notification"("siteId", "createdAt");

-- CreateIndex
CREATE INDEX "Notification_deliveredAt_deliverAfter_idx" ON "Notification"("deliveredAt", "deliverAfter");

-- CreateIndex
CREATE INDEX "Notification_siteId_dedupKey_idx" ON "Notification"("siteId", "dedupKey");

-- CreateIndex
CREATE UNIQUE INDEX "TaskLink_actionItemId_key" ON "TaskLink"("actionItemId");

-- CreateIndex
CREATE INDEX "TaskLink_provider_projectId_idx" ON "TaskLink"("provider", "projectId");

-- CreateIndex
CREATE INDEX "TaskLink_verifyAfter_idx" ON "TaskLink"("verifyAfter");

