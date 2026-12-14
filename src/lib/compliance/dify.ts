// Dify knowledge-base search: POST {base}/v1/datasets/{dataset_id}/retrieve with the knowledge
// base API key. Used for regulation lookups of claim sentences and for the "test search" box in the settings.
import type { Site } from "@prisma/client";
import { z } from "zod";
import { CATALOG_SECRETS, readCatalogSettings } from "../catalog/settings";
import { readIntegrationSecret } from "../secrets";
import { ServiceError, serviceJson } from "../net/service-request";

export type DifyConfig = {
  baseUrl: string;
  apiKey: string;
  datasetId: string;
  searchMethod: "semantic_search" | "full_text_search" | "hybrid_search" | "keyword_search";
  topK: number;
  scoreThreshold: number;
};

export type RegulationRecord = { score: number; content: string; documentName: string | null; documentId: string | null; segmentId: string | null };

/** Connection data of a site (null when base URL, dataset id or key is missing). `enabled` is not required here. */
export function difyConfig(site: Pick<Site, "settings" | "integrations">): DifyConfig | null {
  const d = readCatalogSettings(site.settings).compliance.dify;
  let apiKey: string | undefined;
  try {
    apiKey = readIntegrationSecret(site.integrations, CATALOG_SECRETS.difyApiKey);
  } catch {
    apiKey = undefined;
  }
  if (!d.baseUrl || !d.datasetId || !apiKey) return null;
  return { baseUrl: d.baseUrl, apiKey, datasetId: d.datasetId, searchMethod: d.searchMethod, topK: d.topK, scoreThreshold: d.scoreThreshold };
}

/** "https://dify.example.com", ".../v1" and ".../v1/" all map to the same API root. */
export function difyApiRoot(baseUrl: string) {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return /\/v1$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

const responseSchema = z.object({
  records: z.array(z.object({
    score: z.number().nullable().optional(),
    segment: z.object({
      id: z.string().nullable().optional(),
      content: z.string().default(""),
      document: z.object({ id: z.string().nullable().optional(), name: z.string().nullable().optional() }).passthrough().nullable().optional(),
    }).passthrough(),
  }).passthrough()).default([]),
}).passthrough();

/** Dify limits `query` to 250 characters. */
export const DIFY_QUERY_MAX = 250;

export async function difyRetrieve(cfg: DifyConfig, query: string, opts: { timeoutMs?: number } = {}): Promise<RegulationRecord[]> {
  const q = query.replace(/\s+/g, " ").trim().slice(0, DIFY_QUERY_MAX);
  if (!q) return [];
  if (!/^[0-9a-f-]{8,64}$/i.test(cfg.datasetId)) throw new ServiceError("invalid_url", "Invalid Dify dataset id");
  const { data } = await serviceJson<unknown>(`${difyApiRoot(cfg.baseUrl)}/datasets/${encodeURIComponent(cfg.datasetId)}/retrieve`, {
    method: "POST",
    timeoutMs: opts.timeoutMs ?? 20_000,
    maxBytes: 2 * 1024 * 1024,
    headers: { authorization: `Bearer ${cfg.apiKey}` },
    json: {
      query: q,
      retrieval_model: {
        search_method: cfg.searchMethod,
        reranking_enable: false,
        top_k: cfg.topK,
        score_threshold_enabled: true,
        score_threshold: cfg.scoreThreshold,
      },
    },
  });
  const parsed = responseSchema.safeParse(data);
  if (!parsed.success) throw new ServiceError("http", "Unexpected Dify response");
  return parsed.data.records
    .map((r) => ({
      score: typeof r.score === "number" ? r.score : 0,
      content: r.segment.content.slice(0, 4000),
      documentName: r.segment.document?.name ?? null,
      documentId: r.segment.document?.id ?? null,
      segmentId: r.segment.id ?? null,
    }))
    .filter((r) => r.content && r.score >= cfg.scoreThreshold)
    .sort((a, b) => b.score - a.score);
}
