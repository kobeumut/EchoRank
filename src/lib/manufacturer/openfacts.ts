// Open Beauty Facts (cosmetics) / Open Food Facts (supplements) lookup by EAN: a fallback manufacturer source when the
// brand site has no matching page. Data is ODbL licensed (attribution shown in the UI). The public API allows about
// 15 product reads per minute per IP, enforced here with an in-process limiter.
import { z } from "zod";
import { fetchPublic } from "../distribution/net";

const UA = "EchoRank-CatalogGuard/1.0 (+https://github.com/kobeumut/EchoRank)";
const PER_MINUTE = 15;
const stamps: number[] = [];

function allow(now = Date.now()) {
  while (stamps.length && now - stamps[0] > 60_000) stamps.shift();
  if (stamps.length >= PER_MINUTE) return false;
  stamps.push(now);
  return true;
}

export const OPENFACTS_HOSTS = { open_beauty_facts: "world.openbeautyfacts.org", open_food_facts: "world.openfoodfacts.org" } as const;
export type OpenFactsSource = keyof typeof OPENFACTS_HOSTS;

const productSchema = z.object({
  status: z.union([z.number(), z.string()]).optional(),
  product: z.object({
    product_name: z.string().optional(),
    brands: z.string().optional(),
    quantity: z.string().optional(),
    ingredients_text: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

export type OpenFactsProduct = { source: OpenFactsSource; url: string; name: string | null; brands: string | null; quantity: string | null; ingredientsText: string | null };

/** null = not found, empty, or rate limit reached for this minute (the caller retries in a later window). */
export async function lookupOpenFacts(source: OpenFactsSource, ean: string): Promise<OpenFactsProduct | null> {
  if (!/^\d{8,14}$/.test(ean) || !allow()) return null;
  const host = OPENFACTS_HOSTS[source];
  const api = `https://${host}/api/v2/product/${ean}.json?fields=product_name,brands,quantity,ingredients_text`;
  try {
    const res = await fetchPublic(api, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const text = await res.text();
    if (text.length > 1_000_000) return null;
    const parsed = productSchema.safeParse(JSON.parse(text));
    const p = parsed.success ? parsed.data.product : undefined;
    if (!p || !(p.product_name || p.ingredients_text)) return null;
    return {
      source, url: `https://${host}/product/${ean}`, name: p.product_name?.trim() || null, brands: p.brands?.trim() || null,
      quantity: p.quantity?.trim() || null, ingredientsText: p.ingredients_text?.trim() || null,
    };
  } catch {
    return null;
  }
}

/** Test hook. */
export function resetOpenFactsLimiter() {
  stamps.length = 0;
}
