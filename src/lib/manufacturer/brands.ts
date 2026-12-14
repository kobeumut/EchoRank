// Dynamic brand list: brands come from the site's own products; the user only selects which ones
// are compared and how often. Spelling variants ("Lumvera" / "LumVera") share one brandKey.
import type { BrandSource, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db";
import { notFound } from "../http";
import { COMPARE_FREQUENCIES, type CompareFrequency } from "../constants";
import { getSite } from "../catalog/store";

const DAY = 86_400_000;
export const COMPARE_INTERVAL_MS: Record<CompareFrequency, number> = { window: 0, daily: DAY, weekly: 7 * DAY, monthly: 30 * DAY };

/** Rebuilds brand rows from active products: counts, spelling variants, product kinds and GS1 prefixes. */
export async function syncBrands(siteId: string) {
  const rows = await prisma.product.findMany({ where: { siteId, status: "active", brandKey: { not: null } }, select: { brand: true, brandKey: true, kind: true, gtin: true } });
  type Group = { spellings: Map<string, number>; kinds: Record<string, number>; prefixes: Map<string, number>; count: number };
  const groups = new Map<string, Group>();
  for (const r of rows) {
    const g: Group = groups.get(r.brandKey!) ?? { spellings: new Map(), kinds: {}, prefixes: new Map(), count: 0 };
    g.count++;
    if (r.brand) g.spellings.set(r.brand.trim(), (g.spellings.get(r.brand.trim()) ?? 0) + 1);
    g.kinds[r.kind] = (g.kinds[r.kind] ?? 0) + 1;
    if (r.gtin && r.gtin.length === 13) g.prefixes.set(r.gtin.slice(0, 7), (g.prefixes.get(r.gtin.slice(0, 7)) ?? 0) + 1);
    groups.set(r.brandKey!, g);
  }
  const existing = await prisma.brandSource.findMany({ where: { siteId } });
  const byKey = new Map(existing.map((b) => [b.brandKey, b]));
  let created = 0;
  for (const [brandKey, g] of groups) {
    const spellings = [...g.spellings.entries()].sort((a, b) => b[1] - a[1]);
    const data = {
      brandName: spellings[0]?.[0] ?? brandKey,
      aliases: spellings.map(([s]) => s) as Prisma.InputJsonValue,
      productCount: g.count,
      kinds: g.kinds as Prisma.InputJsonValue,
      gs1Prefixes: [...g.prefixes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([p]) => p) as Prisma.InputJsonValue,
      active: true,
    };
    if (byKey.has(brandKey)) await prisma.brandSource.update({ where: { id: byKey.get(brandKey)!.id }, data });
    else {
      await prisma.brandSource.create({ data: { siteId, brandKey, ...data } });
      created++;
    }
  }
  const gone = existing.filter((b) => !groups.has(b.brandKey) && b.active);
  if (gone.length) await prisma.brandSource.updateMany({ where: { id: { in: gone.map((b) => b.id) } }, data: { active: false, productCount: 0 } });
  return { brands: groups.size, created, inactive: gone.length };
}

export const brandListQuery = z.object({
  q: z.string().trim().max(100).optional(),
  selected: z.enum(["0", "1"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export async function listBrands(siteId: string, q: z.infer<typeof brandListQuery>) {
  await getSite(siteId);
  const where: Prisma.BrandSourceWhereInput = {
    siteId, active: true,
    ...(q.selected ? { selected: q.selected === "1" } : {}),
    ...(q.q ? { OR: [{ brandName: { contains: q.q } }, { brandKey: { contains: q.q } }] } : {}),
  };
  const brands = await prisma.brandSource.findMany({ where, orderBy: [{ selected: "desc" }, { productCount: "desc" }], take: q.limit, include: { _count: { select: { products: true } } } });
  const open = await prisma.actionItem.findMany({ where: { siteId, ruleId: { startsWith: "accuracy." }, status: { in: ["open", "in_progress", "verifying"] } }, select: { details: true } });
  const openByBrand = new Map<string, number>();
  for (const o of open) {
    const key = (o.details as { brandKey?: string } | null)?.brandKey;
    if (key) openByBrand.set(key, (openByBrand.get(key) ?? 0) + 1);
  }
  return {
    items: brands.map(({ _count, ...b }) => ({ ...serializeBrand(b), indexedProducts: _count.products, openDifferences: openByBrand.get(b.brandKey) ?? 0 })),
    total: await prisma.brandSource.count({ where }),
  };
}

export function serializeBrand(b: BrandSource) {
  return {
    id: b.id, brandKey: b.brandKey, brandName: b.brandName, aliases: b.aliases, productCount: b.productCount, kinds: b.kinds,
    selected: b.selected, compareEvery: b.compareEvery, discoveryStatus: b.discoveryStatus, officialDomain: b.officialDomain,
    domainConfidence: b.domainConfidence, candidates: b.candidates, lastDiscoveredAt: b.lastDiscoveredAt, lastIndexedAt: b.lastIndexedAt,
    lastComparedAt: b.lastComparedAt, nextCompareAt: b.nextCompareAt,
  };
}

const domainInput = z.string().trim().max(200).refine((v) => {
  try {
    const u = new URL(v.includes("://") ? v : `https://${v}`);
    return u.protocol === "https:" && !u.username && !u.password && u.hostname.includes(".");
  } catch {
    return false;
  }
}, "Expected an https site, e.g. https://www.brand.example");

export const brandUpdateInput = z.object({
  selected: z.boolean().optional(),
  compareEvery: z.enum(COMPARE_FREQUENCIES).optional(),
  /** Manual override of the discovered manufacturer site; null clears it and re-runs discovery. */
  officialDomain: domainInput.nullable().optional(),
}).strict();

export async function updateBrand(siteId: string, brandKey: string, input: z.infer<typeof brandUpdateInput>) {
  const brand = await prisma.brandSource.findUnique({ where: { siteId_brandKey: { siteId, brandKey } } });
  if (!brand) throw notFound("Brand");
  const data: Prisma.BrandSourceUpdateInput = {};
  if (input.selected !== undefined) {
    data.selected = input.selected;
    if (input.selected && !brand.selected) data.nextCompareAt = new Date();
  }
  if (input.compareEvery) data.compareEvery = input.compareEvery;
  if (input.officialDomain !== undefined) {
    if (input.officialDomain === null) Object.assign(data, { officialDomain: null, discoveryStatus: "pending", domainConfidence: null, nextCompareAt: new Date() });
    else {
      const u = new URL(input.officialDomain.includes("://") ? input.officialDomain : `https://${input.officialDomain}`);
      Object.assign(data, { officialDomain: `https://${u.host}/`, discoveryStatus: "overridden", domainConfidence: 1, lastIndexedAt: null, nextCompareAt: new Date() });
    }
  }
  return serializeBrand(await prisma.brandSource.update({ where: { id: brand.id }, data }));
}

/** Bulk selection: the top `count` brands by product count (UI shortcut). */
export async function selectTopBrands(siteId: string, count: number) {
  const top = await prisma.brandSource.findMany({ where: { siteId, active: true }, orderBy: { productCount: "desc" }, take: count, select: { id: true } });
  await prisma.brandSource.updateMany({ where: { id: { in: top.map((b) => b.id) }, selected: false }, data: { selected: true, nextCompareAt: new Date() } });
  return { selected: top.length };
}

export const matchUpdateInput = z.object({ status: z.enum(["confirmed", "rejected"]) }).strict();

/** User decision on a product <-> manufacturer page match. A rejected match is never used again; its items close. */
export async function updateMatch(siteId: string, productId: string, matchId: string, input: z.infer<typeof matchUpdateInput>) {
  const match = await prisma.manufacturerMatch.findFirst({ where: { id: matchId, productId, product: { siteId } }, include: { product: true } });
  if (!match) throw notFound("Match");
  const updated = await prisma.manufacturerMatch.update({ where: { id: match.id }, data: { status: input.status, ...(input.status === "confirmed" ? { comparedAt: null } : {}) } });
  if (input.status === "rejected") {
    await prisma.productDiscrepancy.updateMany({ where: { matchId: match.id, status: "open" }, data: { status: "ignored" } });
    const items = await prisma.actionItem.findMany({ where: { siteId, targetUrl: match.product.url, ruleId: { startsWith: "accuracy." }, status: { in: ["open", "in_progress", "verifying"] } } });
    const ids = items.filter((i) => (i.details as { sourceUrl?: string } | null)?.sourceUrl === match.sourceUrl).map((i) => i.id);
    if (ids.length) await prisma.actionItem.updateMany({ where: { id: { in: ids } }, data: { status: "dismissed" } });
  } else if (match.product.brandKey) {
    // Confirmed: compare again in the next window.
    await prisma.brandSource.updateMany({ where: { siteId, brandKey: match.product.brandKey }, data: { nextCompareAt: new Date() } });
  }
  return updated;
}

export const productUpdateInput = z.object({ compareOptOut: z.boolean() }).strict();

export async function updateProduct(siteId: string, productId: string, input: z.infer<typeof productUpdateInput>) {
  const product = await prisma.product.findFirst({ where: { id: productId, siteId } });
  if (!product) throw notFound("Product");
  return prisma.product.update({ where: { id: product.id }, data: { compareOptOut: input.compareOptOut } });
}
