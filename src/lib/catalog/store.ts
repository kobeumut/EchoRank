// Reads and writes Site.settings.catalog without touching the other site settings.
import type { Prisma, Site } from "@prisma/client";
import { prisma } from "../db";
import { notFound } from "../http";
import { mergeCatalogSettings, readCatalogSettings, type CatalogSettings, type CatalogSettingsPatch } from "./settings";

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export async function getSite(siteId: string): Promise<Site> {
  const site = await prisma.site.findUnique({ where: { id: siteId } });
  if (!site) throw notFound("Site");
  return site;
}

export async function saveCatalogSettings(siteId: string, patch: CatalogSettingsPatch): Promise<CatalogSettings> {
  const site = await getSite(siteId);
  const next = mergeCatalogSettings(readCatalogSettings(site.settings), patch);
  await prisma.site.update({
    where: { id: siteId },
    data: { settings: { ...asObject(site.settings), catalog: next } as unknown as Prisma.InputJsonValue },
  });
  return next;
}
